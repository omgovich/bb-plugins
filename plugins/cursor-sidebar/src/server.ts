// bb-plugin-cursor-sidebar backend — order overlay, view prefs, project icons,
// and the `bb cursor-sidebar icon` command.
//
// This state lives in the plugin's own SQLite database, never on a BB thread.
// Uninstalling the plugin removes it. Native BB projects, threads, pins and
// folders stay on the host.
//
// Derived from bb-plugin-thread-inbox (MIT, Copyright (c) 2026 Michael Yong);
// see THIRD-PARTY-NOTICES.md at the repository root.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  PROJECT_ICON_CHANNEL,
  SIDEBAR_VIEW_CHANNEL,
  THREAD_ORDER_CHANNEL,
  THREAD_SECTIONS_CHANNEL,
} from "./channels";
import { registerIconCli } from "./icon-cli";
import { coerceSidebarView } from "./sidebar-view";

const migrations = [
  // `snoozed_*` are kept only so an existing store migrates without a table
  // rewrite. They are cleared on load and never written again.
  `CREATE TABLE IF NOT EXISTS thread_lifecycle (
     thread_id      TEXT PRIMARY KEY,
     settled_at     INTEGER,
     snoozed_until  INTEGER,
     snoozed_at     INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS thread_order (
     scope      TEXT NOT NULL,
     thread_id  TEXT NOT NULL,
     position   INTEGER NOT NULL,
     PRIMARY KEY (scope, thread_id)
   )`,
  `CREATE TABLE IF NOT EXISTS thread_order_revision (
     scope     TEXT PRIMARY KEY,
     revision  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS project_visibility (
     project_id  TEXT PRIMARY KEY,
     hidden      INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sidebar_view (
     id          INTEGER PRIMARY KEY CHECK (id = 1),
     json        TEXT NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
  // Appended, never inserted: the migration runner matches recorded statements
  // by index, so a new migration only ever goes at the end. A project icon is
  // this plugin's overlay on a native project; the SDK has no field for it.
  `CREATE TABLE IF NOT EXISTS project_icon (
     project_id  TEXT PRIMARY KEY,
     icon        TEXT NOT NULL,
     updated_at  INTEGER
   )`,
  // Threads this sidebar took out of the Account Pooler. The pooler keeps its
  // own record privately, so the sidebar remembers what it set.
  `CREATE TABLE IF NOT EXISTS pool_bypass (
     thread_id   TEXT PRIMARY KEY,
     updated_at  INTEGER NOT NULL
   )`,
];

const scopeSchema = z.string().trim().min(1).max(400);

// The overlay only guarantees a non-empty string; glyph names are validated in
// the app against the icon registry, never by importing React code here.
const projectIconRowSchema = z.object({
  projectId: z.string(),
  icon: z.string(),
});

// An uploaded icon is stored inline as a PNG data URL. The app shrinks it to
// 64px before sending, so the cap is generous headroom, not a working size.
const PROJECT_ICON_IMAGE_PREFIX = "data:image/png;base64,";
const projectIconSchema = z.union([
  z.string().trim().min(1).max(100),
  z
    .string()
    .max(256 * 1024)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
    .refine((value) => value.length > PROJECT_ICON_IMAGE_PREFIX.length),
]);

const viewGroupBySchema = z.enum(["workspace", "updated", "status", "environment"]);
const viewConversationOrderSchema = z.enum(["updated", "status"]);
const viewGroupOrderSchema = z.enum(["manual", "updated"]);
/** How the project list is arranged: by hand, or by each project's worst status. */
const viewProjectOrderSchema = z.enum(["manual", "status"]);
const viewStatusFilterSchema = z.enum(["input", "failed", "working", "unread", "idle"]);
const sidebarViewSchema = z
  .object({
    groupBy: viewGroupBySchema,
    sortConversationsBy: viewConversationOrderSchema,
    sortGroupsBy: viewGroupOrderSchema,
    sortProjectsBy: viewProjectOrderSchema.default("manual"),
    statusFilter: z.array(viewStatusFilterSchema).max(5),
    environmentFilter: z.array(z.string().trim().min(1).max(200)).max(200).nullable(),
    show: z.object({
      updated: z.boolean(),
      environment: z.boolean(),
      branch: z.boolean(),
      host: z.boolean(),
      pr: z.boolean(),
    }),
  })
  .strict();
export type SidebarView = z.infer<typeof sidebarViewSchema>;
export { sidebarViewSchema };

// Optional Workspaces plugin integration (see src/workspace-tabs.ts). These
// SDK calls are newer than this plugin's minimum SDK, so they are typed here
// and feature-detected at runtime.
const WORKSPACES_PLUGIN_ID = "workspaces";
const WORKSPACES_CHECK_MS = 30_000;

interface WorkspaceTabsSdk {
  threads: {
    experimental_listPluginMetadata?: (args: { pluginId: string; threadIds: readonly string[] }) => Promise<{
      threads: { threadId: string; metadata: Record<string, unknown> }[];
    }>;
  };
  plugins?: {
    list?: () => Promise<{ plugins: { id: string; enabled: boolean; status?: string }[] }>;
  };
}

const pluginChecks = new Map<string, { at: number; running: boolean }>();

/** Whether another plugin is installed, enabled and running; cached briefly. */
async function pluginRunning(sdk: WorkspaceTabsSdk, pluginId: string): Promise<boolean> {
  const cached = pluginChecks.get(pluginId);
  if (cached && Date.now() - cached.at < WORKSPACES_CHECK_MS) return cached.running;
  let running = false;
  try {
    const result = await sdk.plugins?.list?.();
    const plugin = result?.plugins.find((entry) => entry.id === pluginId);
    running = plugin !== undefined && plugin.enabled && (plugin.status === undefined || plugin.status === "running");
  } catch {
    running = false;
  }
  pluginChecks.set(pluginId, { at: Date.now(), running });
  return running;
}

const workspacesPluginRunning = (sdk: WorkspaceTabsSdk) => pluginRunning(sdk, WORKSPACES_PLUGIN_ID);

const ACCOUNT_POOL_PLUGIN_ID = "account-pool";

/** Runs the bb CLI, which may not be on the bb server's PATH. */
async function runBb(args: string[]): Promise<{ ok: boolean; output: string }> {
  const candidates = [process.env.BB_CLI, `${process.env.HOME}/.bb/bin/bb`, "bb"].filter(Boolean) as string[];
  for (const bin of candidates) {
    const result = await new Promise<{ ok: boolean; output: string; missing: boolean }>((resolve) => {
      execFile(bin, args, { timeout: 30_000 }, (error, stdout, stderr) => {
        const missing = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
        resolve({ ok: error === null, output: (error === null ? stdout : stderr || stdout || String(error)).trim(), missing });
      });
    });
    if (!result.missing) return { ok: result.ok, output: result.output };
  }
  return { ok: false, output: "The bb command was not found." };
}

export const cursorSidebarRpcContract = defineRpcContract({
  listWorkspaces: {
    input: z.object({ environmentIds: z.array(z.string().min(1)).max(100) }),
    output: z.object({
      workspaces: z.array(
        z.object({
          environmentId: z.string(),
          path: z.string().nullable(),
          name: z.string().nullable(),
          hostId: z.string(),
        }),
      ),
    }),
  },
  listWorkspaceTabs: {
    input: z.object({ threadIds: z.array(z.string().min(1)).max(100) }),
    output: z.object({
      available: z.boolean(),
      threads: z.array(
        z.object({
          threadId: z.string(),
          workspaceId: z.string().nullable(),
          workspaceName: z.string().nullable(),
        }),
      ),
    }),
  },
  primaryHost: {
    input: z.object({}),
    output: z.object({ hostId: z.string().nullable() }),
  },
  poolState: {
    input: z.object({}),
    output: z.object({ available: z.boolean(), bypassed: z.array(z.string()) }),
  },
  setPoolBypass: {
    input: z.object({ threadId: z.string().trim().min(1), bypassed: z.boolean() }),
    output: z.object({ ok: z.boolean(), message: z.string() }),
  },
  revealWorkspace: {
    input: z.object({ environmentId: z.string().trim().min(1) }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  },
  deleteNativeProject: {
    input: z.object({ projectId: z.string().trim().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  listProjectIcons: {
    input: z.object({}),
    output: z.object({ icons: z.array(projectIconRowSchema) }),
  },
  setProjectIcon: {
    input: z.object({
      projectId: z.string().trim().min(1),
      icon: projectIconSchema.nullable(),
    }),
    output: z.object({ icons: z.array(projectIconRowSchema) }),
  },
  sidebarView: {
    input: z.object({}),
    output: z.object({ view: sidebarViewSchema.nullable() }),
  },
  setSidebarView: {
    input: z.object({ view: sidebarViewSchema }),
    output: z.object({ view: sidebarViewSchema }),
  },
  listThreadOrders: {
    input: z.object({}),
    output: z.object({
      orders: z.array(
        z.object({
          scope: z.string(),
          threadIds: z.array(z.string()),
          revision: z.number().int().nonnegative(),
        }),
      ),
    }),
  },
  reorderThreads: {
    input: z
      .object({
        scope: scopeSchema,
        threadIds: z.array(z.string().trim().min(1)).max(10_000),
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict(),
    output: z.object({
      threadIds: z.array(z.string()),
      revision: z.number().int().nonnegative(),
      applied: z.boolean(),
    }),
  },
  listThreadSections: {
    input: z.object({}),
    output: z.object({
      sections: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
  renameThreadSection: {
    input: z.object({
      id: z.string().trim().min(1),
      name: z.string().trim().min(1).max(200),
    }),
    output: z.object({ section: z.object({ id: z.string(), name: z.string() }) }),
  },
  deleteThreadSection: {
    input: z.object({ id: z.string().trim().min(1) }),
    output: z.object({ updatedThreadCount: z.number().int().nonnegative() }),
  },
  setThreadSection: {
    input: z.object({
      threadIds: z.array(z.string().trim().min(1)).min(1).max(500),
      sectionId: z.string().trim().min(1).nullable(),
    }),
    output: z.object({
      updated: z.array(z.string()),
      failed: z.array(z.string()),
    }),
  },
  setThreadParent: {
    input: z.object({
      threadId: z.string().trim().min(1),
      parentThreadId: z.string().trim().min(1).nullable(),
    }),
    output: z.object({
      threadId: z.string(),
      parentThreadId: z.string().nullable(),
    }),
  },
});

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, migrations);

  const readIcons = (): Array<{ projectId: string; icon: string }> =>
    (
      db
        .prepare(`SELECT project_id, icon FROM project_icon ORDER BY project_id`)
        .all() as Array<{ project_id: string; icon: string }>
    ).map((row) => ({ projectId: row.project_id, icon: row.icon }));

  const writeIcon = (projectId: string, icon: string | null): void => {
    if (icon === null) {
      db.prepare(`DELETE FROM project_icon WHERE project_id = ?`).run(projectId);
      return;
    }
    db.prepare(
      `INSERT INTO project_icon (project_id, icon, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET icon = excluded.icon, updated_at = excluded.updated_at`,
    ).run(projectId, icon, Date.now());
  };

  // Every icon write goes through here so open sidebars reload, whether it came
  // from the picker or from `bb cursor-sidebar icon`.
  const saveIcon = (projectId: string, icon: string | null): void => {
    writeIcon(projectId, icon);
    bb.realtime.publish(PROJECT_ICON_CHANNEL, { projectId });
  };

  registerIconCli(bb, {
    read: (projectId) =>
      (
        db.prepare(`SELECT icon FROM project_icon WHERE project_id = ?`).get(projectId) as
          | { icon: string }
          | undefined
      )?.icon ?? null,
    save: saveIcon,
  });

  const readSidebarView = (): SidebarView | null => {
    const row = db
      .prepare(`SELECT json FROM sidebar_view WHERE id = 1`)
      .get() as { json: string } | undefined;
    if (row === undefined) return null;
    try {
      const parsed = sidebarViewSchema.safeParse(JSON.parse(row.json));
      if (parsed.success) return parsed.data;
      // A row written by an older client can carry a value this version no
      // longer accepts (a removed enum, a stale shape). Coerce it the same way
      // the app does rather than discarding every stored choice.
      return coerceSidebarView(JSON.parse(row.json));
    } catch {
      return null;
    }
  };

  const writeSidebarView = (view: SidebarView): void => {
    db.prepare(
      `INSERT INTO sidebar_view (id, json, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(view), Date.now());
  };

  const readOrders = () => {
    const rows = db
      .prepare(`SELECT scope, thread_id FROM thread_order ORDER BY scope, position`)
      .all() as Array<{ scope: string; thread_id: string }>;
    const revisions = new Map(
      (
        db
          .prepare(`SELECT scope, revision FROM thread_order_revision`)
          .all() as Array<{ scope: string; revision: number }>
      ).map((row) => [row.scope, row.revision]),
    );
    const grouped = new Map<string, string[]>();
    // Seed from the revisions so a scope whose ids were all removed still
    // reports its revision, instead of looking like revision 0 to a client.
    for (const scope of revisions.keys()) grouped.set(scope, []);
    for (const row of rows) {
      const held = grouped.get(row.scope);
      if (held) held.push(row.thread_id);
      else grouped.set(row.scope, [row.thread_id]);
    }
    return [...grouped.entries()].map(([scope, threadIds]) => ({
      scope,
      threadIds,
      revision: revisions.get(scope) ?? 0,
    }));
  };

  bb.rpc.register(cursorSidebarRpcContract, {
    async listWorkspaces({ environmentIds }) {
      const workspaces = await Promise.all(
        [...new Set(environmentIds)].map(async (environmentId) => {
          try {
            const env = await bb.sdk.environments.get({ environmentId });
            return {
              environmentId,
              path: env.path,
              name: env.name,
              hostId: env.hostId,
            };
          } catch {
            return null;
          }
        }),
      );
      return { workspaces: workspaces.filter((env) => env !== null) };
    },
    async listWorkspaceTabs({ threadIds }) {
      const sdk = bb.sdk as unknown as WorkspaceTabsSdk;
      const list = sdk.threads.experimental_listPluginMetadata;
      if (typeof list !== "function" || !(await workspacesPluginRunning(sdk))) {
        return { available: false, threads: [] };
      }
      try {
        const result = await list.call(sdk.threads, { pluginId: WORKSPACES_PLUGIN_ID, threadIds });
        return {
          available: true,
          threads: result.threads.map(({ threadId, metadata }) => ({
            threadId,
            workspaceId: typeof metadata.workspaceId === "string" && metadata.workspaceId ? metadata.workspaceId : null,
            workspaceName:
              typeof metadata.workspaceName === "string" && metadata.workspaceName.trim()
                ? metadata.workspaceName.trim()
                : null,
          })),
        };
      } catch {
        return { available: false, threads: [] };
      }
    },
    // Whether the Account Pooler is on, and which threads this sidebar took
    // out of it.
    async poolState() {
      const available = await pluginRunning(bb.sdk as unknown as WorkspaceTabsSdk, ACCOUNT_POOL_PLUGIN_ID);
      const rows = db.prepare(`SELECT thread_id FROM pool_bypass`).all() as Array<{ thread_id: string }>;
      return { available, bypassed: rows.map((row) => row.thread_id) };
    },
    // Takes a thread out of the pool (it then uses this machine's own login)
    // or puts it back, through the pooler's own CLI.
    async setPoolBypass({ threadId, bypassed }) {
      const result = await runBb(["pool", "bypass", threadId, ...(bypassed ? [] : ["--off"]), "--json"]);
      if (!result.ok) {
        let message = result.output;
        try {
          message = (JSON.parse(result.output) as { error?: { message?: string } }).error?.message ?? message;
        } catch {
          // Plain-text failure: keep it as is.
        }
        return { ok: false, message };
      }
      if (bypassed) {
        db.prepare(`INSERT INTO pool_bypass (thread_id, updated_at) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`).run(threadId, Date.now());
      } else {
        db.prepare(`DELETE FROM pool_bypass WHERE thread_id = ?`).run(threadId);
      }
      return { ok: true, message: "" };
    },
    async primaryHost() {
      const config = await bb.sdk.system.config();
      return { hostId: config.primaryHostId };
    },
    // Opens an environment's folder in the file manager of the machine bb runs
    // on. The client names an environment, never a path, and only one that
    // lives on this machine is opened.
    async revealWorkspace({ environmentId }) {
      const [env, config] = await Promise.all([
        bb.sdk.environments.get({ environmentId }),
        bb.sdk.system.config(),
      ]);
      if (env.hostId !== config.primaryHostId) {
        return { ok: false, reason: "This workspace is on another machine." };
      }
      if (!env.path) return { ok: false, reason: "This chat has no workspace folder." };
      try {
        if (!(await stat(env.path)).isDirectory()) throw new Error("not a directory");
      } catch {
        return { ok: false, reason: "The workspace folder no longer exists." };
      }
      const opener =
        process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      await new Promise<void>((resolve) => {
        execFile(opener, [env.path as string], () => resolve());
      });
      return { ok: true, reason: null };
    },
    async deleteNativeProject({ projectId }) {
      await bb.sdk.projects.delete({ projectId });
      db.prepare(`DELETE FROM project_icon WHERE project_id = ?`).run(projectId);
      return { ok: true as const };
    },
    listProjectIcons() {
      return { icons: readIcons() };
    },
    setProjectIcon({ projectId, icon }) {
      saveIcon(projectId, icon);
      return { icons: readIcons() };
    },
    sidebarView() {
      return { view: readSidebarView() };
    },
    setSidebarView({ view }) {
      writeSidebarView(view);
      bb.realtime.publish(SIDEBAR_VIEW_CHANNEL, {});
      return { view };
    },
    async listThreadOrders() {
      return { orders: readOrders() };
    },
    async reorderThreads({ scope, threadIds, expectedRevision }) {
      const uniqueIds = [...new Set(threadIds)];
      const replace = db.transaction((ids: readonly string[]) => {
        const revisionRow = db
          .prepare(`SELECT revision FROM thread_order_revision WHERE scope = ?`)
          .get(scope) as { revision: number } | undefined;
        const revision = revisionRow?.revision ?? 0;
        if (revision !== expectedRevision) return { applied: false, revision };
        db.prepare(`DELETE FROM thread_order WHERE scope = ?`).run(scope);
        const insert = db.prepare(
          `INSERT INTO thread_order (scope, thread_id, position) VALUES (?, ?, ?)`,
        );
        ids.forEach((threadId, position) => insert.run(scope, threadId, position));
        const nextRevision = revision + 1;
        db.prepare(
          `INSERT INTO thread_order_revision (scope, revision) VALUES (?, ?)
           ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision`,
        ).run(scope, nextRevision);
        return { applied: true, revision: nextRevision };
      });
      const result = replace(uniqueIds);
      if (result.applied) {
        bb.realtime.publish(THREAD_ORDER_CHANNEL, { scope });
        return { threadIds: uniqueIds, revision: result.revision, applied: true };
      }
      const current = readOrders().find((order) => order.scope === scope);
      return {
        threadIds: current?.threadIds ?? [],
        revision: result.revision,
        applied: false,
      };
    },
    async listThreadSections() {
      try {
        const sections = await bb.sdk.threadSections.list();
        return { sections: sections.map((section) => ({ id: section.id, name: section.name })) };
      } catch {
        throw new Error("Thread sections are unavailable on this host.");
      }
    },
    async renameThreadSection({ id, name }) {
      const section = await bb.sdk.threadSections.update({ id, name });
      bb.realtime.publish(THREAD_SECTIONS_CHANNEL, { id: section.id });
      return { section: { id: section.id, name: section.name } };
    },
    async deleteThreadSection({ id }) {
      const result = await bb.sdk.threadSections.delete({ id });
      bb.realtime.publish(THREAD_SECTIONS_CHANNEL, { id });
      return { updatedThreadCount: result.updatedThreadCount };
    },
    async setThreadSection({ threadIds, sectionId }) {
      const uniqueIds = [...new Set(threadIds)];
      const updated: string[] = [];
      const failed: string[] = [];
      for (const threadId of uniqueIds) {
        try {
          await bb.sdk.threads.update({ threadId, sectionId });
          updated.push(threadId);
        } catch {
          failed.push(threadId);
        }
      }
      return { updated, failed };
    },
    async setThreadParent({ threadId, parentThreadId }) {
      await bb.sdk.threads.update({ threadId, parentThreadId });
      return { threadId, parentThreadId };
    },
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    try {
      const scopes = (
        db
          .prepare(`SELECT DISTINCT scope FROM thread_order WHERE thread_id = ?`)
          .all(thread.id) as Array<{ scope: string }>
      ).map((row) => row.scope);
      if (scopes.length === 0) return;
      // Removing an id changes the authoritative set, so the revision must
      // move too; otherwise a client holding the old revision could pass its
      // compare-and-set and write the deleted id back.
      db.transaction(() => {
        db.prepare(`DELETE FROM thread_order WHERE thread_id = ?`).run(thread.id);
        const bump = db.prepare(
          `INSERT INTO thread_order_revision (scope, revision) VALUES (?, 1)
           ON CONFLICT(scope) DO UPDATE SET revision = revision + 1`,
        );
        for (const scope of scopes) bump.run(scope);
      })();
      for (const scope of scopes) bb.realtime.publish(THREAD_ORDER_CHANNEL, { scope });
    } catch {
      // The store is closing during shutdown; its rows go with it.
    }
  });
}

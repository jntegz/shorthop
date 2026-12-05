import { Hono } from "hono";
import { FILE_MAX_BYTES } from "../../shared/files";
import { filesSettingsSchema, uploadFileQuerySchema } from "../../shared/schemas";
import type { FilesDTO } from "../../shared/types";
import { nowSec, setSettingStmt } from "../db";
import { FILES_LIMIT_KEY, filesAvailable, filesLimitGb, filesUsage, freeFiles, saveFile } from "../files";
import { validate, type AppEnv } from "../hono";

const NOT_SET_UP = { error: "File links aren't set up: bind an R2 bucket as FILES (Settings → General → Files shows how, and docs/SETUP.md#files).", code: "no_files" } as const;
const TOO_LARGE = { error: "The file must be 95 MB or smaller.", code: "too_large" } as const;

const withFiles = (env: Env): (Env & { FILES: R2Bucket }) | null => (env.FILES ? (env as Env & { FILES: R2Bucket }) : null);

export const filesApi = new Hono<AppEnv>()
  /** How much is stored, for Settings. */
  .get("/", async (c) => {
    const [usage, limitGb] = await Promise.all([filesUsage(c.env.DB), filesLimitGb(c.env.DB)]);
    const dto: FilesDTO = { available: filesAvailable(c.env), backups: Boolean((c.env as { BACKUPS?: unknown }).BACKUPS), limitGb, ...usage };
    return c.json(dto);
  })

  /** Uploads a file: the raw bytes as the body, its name in the query. A link serves it once saved with its key. */
  .post("/", validate("query", uploadFileQuerySchema), async (c) => {
    const env = withFiles(c.env);
    if (!env) return c.json(NOT_SET_UP, 501);
    try {
      // Per person, as other uploads and lookups: each one is a write to R2.
      if (!(await env.PUBLIC_LIMITER.limit({ key: `files:${c.get("identity")}` })).success) return c.json({ error: "Too many uploads in a minute. Try again shortly." }, 429);
    } catch (err) {
      console.error(JSON.stringify({ message: "upload rate limiter failed", error: String(err) }));
    }
    const length = c.req.header("Content-Length");
    if (length === undefined) return c.json({ error: "Send the file with its Content-Length." }, 411);
    const bytes = Number(length);
    if (!Number.isInteger(bytes) || bytes < 1 || !c.req.raw.body) return c.json({ error: "The file is empty." }, 400);
    if (bytes > FILE_MAX_BYTES) return c.json(TOO_LARGE, 413);
    const result = await saveFile(env, c.req.valid("query").name, c.req.raw.body, bytes, c.get("identity"));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ file: result.file }, 201);
  })

  .put("/settings", validate("json", filesSettingsSchema), async (c) => {
    const { limitGb } = c.req.valid("json");
    await setSettingStmt(c.env.DB, FILES_LIMIT_KEY, String(limitGb)).run();
    return c.json({ limitGb });
  })

  /** Deletes the files no link uses now, also those kept for history and deleted links. */
  .post("/free", async (c) => {
    const env = withFiles(c.env);
    if (!env) return c.json(NOT_SET_UP, 501);
    try {
      return c.json(await freeFiles(env, nowSec()));
    } catch (err) {
      console.error(JSON.stringify({ message: "freeing files failed", error: String(err) }));
      return c.json({ error: "R2 didn't delete the files. Try again in a minute." }, 502);
    }
  });

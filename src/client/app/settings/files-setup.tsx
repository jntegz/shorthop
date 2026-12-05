// Settings → General → Files while no bucket is bound: how to turn file links
// on, step by step, for either way of installing. The same steps as
// docs/SETUP.md, "File links": change both together.

import { useState } from "react";
import { GB, fileSize, FILES_LIMIT_DEFAULT_GB } from "../../../shared/files";
import { Segmented } from "../ui";
import { Code, Snippet } from "./common";
import { Ext, Step } from "./general";

type Install = "setup" | "button";

const BUCKET = "shorthop-files";
/** Short lines: the column is narrow, and the copy button sits at its right. */
const ENTRY = `{
  "binding": "FILES",
  "bucket_name": "${BUCKET}"
}`;

/** `backups`: the weekly backup's bucket is already bound, so R2 is on and the config has an r2_buckets list. */
export function FilesSetup({ backups }: { backups: boolean }) {
  const [install, setInstall] = useState<Install>("setup");
  return (
    <div className="settings-stack">
      <p className="settings-prose">
        Off. Turn this on to let a link open an uploaded file, such as a pitch deck, a menu or a CV. The files stay in an R2 bucket, Cloudflare's file storage, on your own account. Four steps, about ten minutes, once.
      </p>
      <p className="settings-note">How did you install Shorthop?</p>
      <Segmented<Install>
        label="How did you install Shorthop?"
        value={install}
        onChange={setInstall}
        options={[
          { value: "setup", label: "With npm run setup" },
          { value: "button", label: "With the Deploy button" },
        ]}
      />
      <ol className="settings-steps">
        <Step n={1} title="Turn on R2" state={backups ? "done" : "open"} status={backups ? "Done: your weekly backups already use R2." : undefined}>
          <p>
            Sign in to the Cloudflare account that runs Shorthop and open <strong>Storage &amp; databases → R2 → Overview</strong>. The first time, Cloudflare takes you through a checkout to add R2 to the account, and may ask for a payment method.{" "}
            <Ext href="https://dash.cloudflare.com/?to=/:account/r2/overview">Open R2</Ext>
          </p>
          <p className="settings-small">
            10 GB of storage is free each month, and downloads cost nothing extra. Cloudflare bills what goes over, so Shorthop refuses uploads past {fileSize(FILES_LIMIT_DEFAULT_GB * GB)} in all until you change that here.{" "}
            <Ext href="https://developers.cloudflare.com/r2/pricing/">R2 pricing</Ext>
          </p>
        </Step>

        <Step n={2} title="Create a bucket" state="open">
          <p>
            On the same page, create a bucket named <Code>{BUCKET}</Code>. Leave its other settings as they are, and don't give it a public address: that would go around passwords, visit limits and statistics.
          </p>
          {install === "setup" ? (
            <>
              <p>Or in a terminal, in your Shorthop folder:</p>
              <Snippet text={`npx wrangler r2 bucket create ${BUCKET}`} />
            </>
          ) : null}
        </Step>

        <Step n={3} title="Tell Shorthop about it" state="open">
          {install === "button" ? (
            <>
              <p>
                Open <Code>wrangler.toml</Code> in your copy of the repository on GitHub or GitLab, and add this at the very end:
              </p>
              <Snippet text={`[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "${BUCKET}"`} />
            </>
          ) : backups ? (
            <>
              <p>
                In <Code>wrangler.jsonc</Code>, find the <Code>r2_buckets</Code> list that has <Code>BACKUPS</Code>. Put a comma after that entry and add this one:
              </p>
              <Snippet text={ENTRY} />
            </>
          ) : (
            <>
              <p>
                In <Code>wrangler.jsonc</Code>, find the line that starts with <Code>"durable_objects"</Code> and add this above it:
              </p>
              <Snippet text={`"r2_buckets": [
${ENTRY.replace(/^/gm, "  ")}
],`} />
            </>
          )}
          <p className="settings-small">
            Keep the name <Code>FILES</Code> exactly: Shorthop looks for it.
          </p>
        </Step>

        <Step n={4} title="Deploy" state="open">
          {install === "button" ? (
            <p>Commit the change. Cloudflare builds and deploys it by itself, usually within a few minutes.</p>
          ) : (
            <Snippet text="npm run deploy" />
          )}
          <p>
            Then reload this page. It shows how much space your files take, and <strong>Create link</strong> opens a file when you choose <strong>File</strong>.
          </p>
          <p className="settings-small">Did the deploy fail with a message about R2? Check that steps 1 and 2 are done in the same Cloudflare account, then deploy again.</p>
        </Step>
      </ol>
    </div>
  );
}

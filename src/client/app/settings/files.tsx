// Settings → General → Files: how much uploaded files take, the workspace's
// limit, and freeing the space of files no link uses any more.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { FILES_LIMIT_MAX_GB, fileSize } from "../../../shared/files";
import type { FilesDTO } from "../../../shared/types";
import { api, call, keys } from "../../api";
import { SETTINGS_HELP } from "../../lib/help";
import { num } from "../../lib/format";
import { Button, Dialog, ErrorState, Input, Notice, SkeletonText } from "../ui";
import { SettingsSection } from "./common";
import { FilesSetup } from "./files-setup";

const files = (n: number) => `${num(n)} ${n === 1 ? "file" : "files"}`;

function LimitForm({ limitGb }: { limitGb: number }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(String(limitGb));
  const n = Number(draft);
  const valid = Number.isInteger(n) && n >= 1 && n <= FILES_LIMIT_MAX_GB;
  const save = useMutation({
    mutationFn: () => call(api.files.settings.$put({ json: { limitGb: n } })),
    onSuccess: (r) => {
      toast.success(`Files may take up to ${r.limitGb} GB`);
      return qc.invalidateQueries({ queryKey: keys.files });
    },
    onError: (e) => toast.error(e.message),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) save.mutate();
  };
  return (
    <form onSubmit={submit} className="settings-stack">
      <Input
        label="Most space for files, in GB"
        hint="Uploads past it are refused. R2 includes 10 GB free per account, which weekly backups and your other buckets share; Cloudflare bills what goes over."
        error={draft && !valid ? `Enter a whole number from 1 to ${num(FILES_LIMIT_MAX_GB)}.` : undefined}
        type="number"
        inputMode="numeric"
        min={1}
        max={FILES_LIMIT_MAX_GB}
        step={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="settings-actions">
        <Button type="submit" disabled={!valid || n === limitGb} loading={save.isPending}>
          Save limit
        </Button>
      </div>
    </form>
  );
}

function Usage({ data }: { data: FilesDTO }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { unused } = data;
  const free = useMutation({
    mutationFn: () => call(api.files.free.$post()),
    onSuccess: (r) => {
      setConfirming(false);
      toast.success(r.files ? `Deleted ${files(r.files)}, ${fileSize(r.bytes)} freed` : "Nothing left to delete");
      return qc.invalidateQueries({ queryKey: keys.files });
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <>
      <p>
        {data.files ? `${files(data.files)}, ${fileSize(data.bytes)} of ${data.limitGb} GB.` : "No files yet. Choose File as the link type when you create a link."}
        {unused.files ? ` No link uses ${unused.files === data.files ? (unused.files === 1 ? "it" : "them") : `${num(unused.files)} of them (${fileSize(unused.bytes)})`} now; earlier versions are kept so a link's history can bring them back.` : ""}
      </p>
      {unused.files ? (
        <div className="settings-actions">
          <Button onClick={() => setConfirming(true)}>Free up {fileSize(unused.bytes)}…</Button>
        </div>
      ) : null}
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Delete ${files(unused.files)} no link uses?`}
        description="Links keep working. But earlier versions that served these files can't be restored, and deleted links that did come back turned off, without their file. This can't be undone."
        size="sm"
        footer={
          <>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => free.mutate()} loading={free.isPending}>
              Delete files
            </Button>
          </>
        }
      />
    </>
  );
}

export function FilesSection() {
  const q = useQuery({ queryKey: keys.files, queryFn: () => call(api.files.$get()) });
  return (
    <SettingsSection id="files" title="Files" sub="Uploaded files that links open, kept in your R2 bucket." help={SETTINGS_HELP.files}>
      <div className="settings-stack">
        {q.isPending ? (
          <SkeletonText lines={2} />
        ) : q.isError ? (
          <ErrorState compact what="Files" error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : q.data.available ? (
          <>
            <Usage data={q.data} />
            <LimitForm key={q.data.limitGb} limitGb={q.data.limitGb} />
          </>
        ) : (
          <>
            {q.data.files ? <Notice tone="danger">This workspace has {files(q.data.files)}, but no FILES bucket is bound, so links that open one send visitors to their fallback address.</Notice> : null}
            <FilesSetup backups={q.data.backups} />
          </>
        )}
      </div>
    </SettingsSection>
  );
}

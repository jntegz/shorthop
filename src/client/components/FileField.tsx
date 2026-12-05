// The file a file link opens: choose or drop one, watch it upload, then name it
// and say how it opens. The upload belongs to the link once the form is saved;
// one that never is gets deleted after a day (src/worker/files.ts).

import { FileText, Upload } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { FILE_MAX_BYTES, FILE_NAME_MAX, fileSize, opensInBrowser, type LinkFile } from "../../shared/files";
import { uploadFile } from "../api";
import { LINK_HELP } from "../lib/help";
import { cn } from "../lib/utils";
import { Button, Field, InfoTip, Input, Notice, Switch } from "./ui";

interface Props {
  value: LinkFile | null;
  onChange: (file: LinkFile | null) => void;
  /** The form can't be saved while an upload runs. */
  onUploading: (on: boolean) => void;
  /** False when the workspace no longer has its bucket: the saved file stays, nothing new can be uploaded. */
  available: boolean;
  /** Closes the form: a link in it leads away. */
  onLeave: () => void;
  error: string | null;
}

export function FileField({ value, onChange, onUploading, available, onLeave, error }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [upload, setUpload] = useState<{ name: string; size: number; done: number; abort: AbortController } | null>(null);
  const running = useRef<AbortController | null>(null);
  // Closing the form, or switching it to a redirect, ends the upload.
  useEffect(
    () => () => {
      running.current?.abort();
      onUploading(false);
    },
    [],
  );

  const start = async (file: File | undefined) => {
    if (!file || running.current) return;
    if (!file.size) return void toast.error("That file is empty.");
    if (file.size > FILE_MAX_BYTES) return void toast.error(`That file is ${fileSize(file.size)}. The most a link can serve is ${fileSize(FILE_MAX_BYTES)}.`);
    const abort = new AbortController();
    running.current = abort;
    setUpload({ name: file.name, size: file.size, done: 0, abort });
    onUploading(true);
    try {
      const saved = await uploadFile(file, (done) => setUpload((u) => (u ? { ...u, done } : u)), abort.signal);
      onChange({ ...saved, download: value?.download ?? false });
    } catch (err) {
      if (!abort.signal.aborted) toast.error(err instanceof Error ? err.message : "The upload didn't finish. Try again.");
    } finally {
      running.current = null;
      setUpload(null);
      onUploading(false);
    }
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void start(e.dataTransfer.files[0]);
  };
  const percent = upload ? Math.round(upload.done * 100) : 0;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5">
        <span className="text-sm font-medium text-fg">File</span>
        <InfoTip help={LINK_HELP.file} />
      </div>
      {upload ? (
        <div className="rounded-md border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-3">
            <span className="min-w-0 truncate text-sm font-medium text-fg">{upload.name}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => upload.abort.abort()}>
              Cancel upload
            </Button>
          </div>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label={`Uploading ${upload.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted tabular">{percent < 100 ? `${percent}% of ${fileSize(upload.size)}` : "Saving…"}</p>
        </div>
      ) : value ? (
        <div className="space-y-3 rounded-md border border-line bg-surface p-4">
          <div className="flex items-center gap-3">
            <FileText className="size-5 shrink-0 text-accent" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-fg">{value.name}</p>
              <p className="text-xs text-muted">{fileSize(value.size)}</p>
            </div>
            {available ? (
              <Button type="button" size="sm" variant="outline" onClick={() => input.current?.click()}>
                Replace
              </Button>
            ) : null}
          </div>
          <Field label="File name" htmlFor="fileName" hint="What visitors see, and save it as.">
            <Input id="fileName" value={value.name} maxLength={FILE_NAME_MAX} onChange={(e) => onChange({ ...value, name: e.target.value })} />
          </Field>
          {available ? null : <Notice>
              This workspace has no FILES bucket any more, so this link sends visitors to its fallback address.{" "}
              <Link to="/settings#files" className="font-medium underline underline-offset-2" onClick={onLeave}>
                How to bring it back
              </Link>
            </Notice>}
          {opensInBrowser(value.type) ? (
            <Switch id="fileDownload" checked={value.download} onCheckedChange={(v) => onChange({ ...value, download: v })} label="Save instead of opening" description="Visitors get a download rather than the file in their browser." />
          ) : (
            <p className="text-xs text-muted">Visitors save this type of file: browsers don't open it themselves.</p>
          )}
        </div>
      ) : available ? (
        <button
          type="button"
          onClick={() => input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
          aria-describedby="fileHint"
          className={cn(
            "flex w-full flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed px-4 py-8 text-center transition-colors",
            dragging ? "border-accent bg-accent-soft" : error ? "border-danger" : "border-line bg-surface hover:border-accent/50",
          )}
        >
          <Upload className="size-6 text-accent" aria-hidden />
          <span className="text-sm font-medium text-fg">Drop a file or choose one</span>
          <span id="fileHint" className="text-xs text-muted">
            PDF, images, video, documents and more, up to {fileSize(FILE_MAX_BYTES)}
          </span>
        </button>
      ) : (
        <Notice tone="accent">
          File links aren't turned on in this workspace yet. They keep your files in R2, Cloudflare's file storage, on your own account, and take about ten minutes to set up once.{" "}
          <Link to="/settings#files" className="font-medium underline underline-offset-2" onClick={onLeave}>
            Show me how
          </Link>
        </Notice>
      )}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          void start(e.target.files?.[0]);
          // Choosing the same file again is a change too.
          e.target.value = "";
        }}
      />
    </div>
  );
}

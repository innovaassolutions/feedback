"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Upload, type PreviousUpload } from "tus-js-client";
import { api } from "@/lib/client/api";
import { browserClient, supabaseUrl } from "@/lib/supabase/browser";
import { MAX_RECORDING_BYTES, RECORDING_ACCEPT, recordingStoragePath } from "@/lib/files";
import { Button, Field, Notice, inputClass } from "@/components/ui";
import { DeleteButton, EditForm } from "@/components/admin/edit-forms";

export type AdminRecording = { id: string; title: string; file_name: string; size_bytes: number };

const MB = 1024 * 1024;
const megabytes = (bytes: number) => `${Math.round(bytes / MB).toLocaleString()} MB`;
// Supabase's resumable uploads take the file in pieces of exactly 6 MB.
const CHUNK_BYTES = 6 * MB;

type Progress = { sent: number; total: number };
/** A video that's stored but not yet checked and listed. */
type Pending = { recordingId: string; fileName: string; title: string };

/** The start of an MP4 file: an ISO media "ftyp" box. Checked before uploading anything. */
async function startsLikeMp4(file: File): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  return new TextDecoder().decode(head.slice(4, 8)) === "ftyp";
}

/**
 * Session recordings: the course team uploads each video straight to Storage in resumable pieces,
 * so a 500 MB Teams recording survives a dropped connection, and even a reload of this page, then
 * the app checks the stored file and lists it for learners.
 */
export function RecordingsPanel({
  organizationId,
  courseId,
  sessionId,
  recordings,
}: {
  organizationId: string;
  courseId: string;
  sessionId: string;
  recordings: AdminRecording[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const upload = useRef<Upload | null>(null);

  /**
   * Asks the app to check the stored video and list it. If the check couldn't finish, the video
   * stays stored and the check can run again without uploading it again. A refused file is gone.
   */
  async function register(p: Pending) {
    setError(null);
    setFinishing(true);
    const res = await api("POST", `/api/sessions/${sessionId}/recordings`, { recording_id: p.recordingId, file_name: p.fileName, title: p.title });
    setFinishing(false);
    setProgress(null);
    if (res.ok) {
      setPending(null);
      (document.getElementById("recording-form") as HTMLFormElement | null)?.reset();
      router.refresh();
      return;
    }
    const refused = res.status === 422 || res.status === 404 || res.status === 403;
    setPending(refused ? null : p);
    setError(refused || res.status === 503 ? res.error : `${res.error}. The video is uploaded; choose Check the video again.`);
  }
  const folder = `${organizationId}/${courseId}/${sessionId}/`;

  function failed(err: unknown) {
    const status = (err as { originalResponse?: { getStatus(): number } | null }).originalResponse?.getStatus();
    if (status === 413) return "This video is larger than the platform currently accepts. Ask the platform admin to raise the upload limit.";
    if (status === 401 || status === 403) return "You're not allowed to upload here, or you were signed out. Sign in again and retry.";
    return "The upload stopped. Check your connection and choose Upload video again: it carries on from where it stopped.";
  }

  async function start(form: FormData) {
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) return setError("Choose a video to upload.");
    if (file.size > MAX_RECORDING_BYTES) return setError("Videos can be up to 2 GB.");
    if (!/\.mp4$/i.test(file.name) || !(await startsLikeMp4(file))) return setError("Upload an MP4 video, such as a Teams recording.");
    const title = String(form.get("title") ?? "").trim() || file.name.replace(/\.[^.]+$/, "");
    setError(null);
    setPending(null);
    const db = browserClient();
    let path = recordingStoragePath({ organizationId, courseId, sessionId }, crypto.randomUUID(), file.name);

    const tus = new Upload(file, {
      endpoint: `${supabaseUrl()}/storage/v1/upload/resumable`,
      retryDelays: [0, 3000, 5000, 10000, 20000],
      chunkSize: CHUNK_BYTES,
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      // The same file for the same session resumes; for another session it starts afresh.
      fingerprint: async (f) => ["recording", sessionId, f.name, f.size, (f as File).lastModified].join("-"),
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, "x-upsert": "false" },
      metadata: { bucketName: "recordings", objectName: path, contentType: "video/mp4", cacheControl: "3600" },
      // A long upload can outlast the sign-in token, so every request carries a fresh one.
      onBeforeRequest: async (req) => {
        const { data } = await db.auth.getSession();
        if (data.session) req.setHeader("authorization", `Bearer ${data.session.access_token}`);
      },
      onProgress: (sent, total) => setProgress({ sent, total }),
      onError: (err) => {
        upload.current = null;
        setProgress(null);
        setError(failed(err));
      },
      onSuccess: () => {
        upload.current = null;
        void register({ recordingId: path.split("/")[3], fileName: file.name, title });
      },
    });

    // Carry on with an earlier upload of this file to this session, keeping its place in storage.
    const previous: PreviousUpload[] = await tus.findPreviousUploads().catch(() => []);
    const resumable = previous.find((p) => p.metadata?.objectName?.startsWith(folder));
    if (resumable) {
      path = resumable.metadata.objectName;
      tus.options.metadata = { ...tus.options.metadata, objectName: path };
      tus.resumeFromPreviousUpload(resumable);
    }
    upload.current = tus;
    setProgress({ sent: 0, total: file.size });
    tus.start();
  }

  function cancel() {
    void upload.current?.abort();
    upload.current = null;
    setProgress(null);
  }

  const busy = Boolean(progress) || finishing;
  const pct = progress && progress.total ? Math.floor((progress.sent / progress.total) * 100) : 0;

  return (
    <div className="space-y-4">
      <ul className="divide-y divide-border" data-testid="recording-list">
        {recordings.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <p className="font-medium">{r.title}</p>
              <p className="text-sm text-muted">{r.file_name} · {megabytes(r.size_bytes)}</p>
              <div className="mt-2">
                <EditForm toggle="Rename" path={`/api/recordings/${r.id}`} fields={[{ name: "title", label: "Title", value: r.title }]} />
              </div>
            </div>
            <DeleteButton path={`/api/recordings/${r.id}`} what={r.title} label="Remove" />
          </li>
        ))}
        {recordings.length === 0 ? <li className="py-3 text-muted">No recordings yet.</li> : null}
      </ul>
      <form id="recording-form" action={start} className="grid gap-3 sm:grid-cols-2">
        <Field label="Video" hint="An MP4 file, such as a Teams recording, up to 2 GB">
          <input name="file" type="file" required accept={RECORDING_ACCEPT} className={inputClass} disabled={busy} />
        </Field>
        <Field label="Recording title">
          <input name="title" className={inputClass} placeholder="Defaults to the file name" disabled={busy} />
        </Field>
        {progress ? (
          <div className="sm:col-span-2" data-testid="recording-progress">
            <div
              className="h-2 overflow-hidden rounded-theme bg-border"
              role="progressbar"
              aria-label="Upload progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-1 text-sm text-muted">
              {finishing ? "Checking the video…" : `Uploading… ${pct}% (${megabytes(progress.sent)} of ${megabytes(progress.total)}). Keep this page open.`}
            </p>
          </div>
        ) : null}
        {error ? <div className="sm:col-span-2"><Notice tone="danger">{error}</Notice></div> : null}
        {pending && !finishing ? (
          <div className="sm:col-span-2">
            <Button type="button" onClick={() => void register(pending)}>Check the video again</Button>
          </div>
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>{finishing ? "Checking…" : progress ? "Uploading…" : "Upload video"}</Button>
          {progress && !finishing ? <Button type="button" variant="ghost" onClick={cancel}>Cancel</Button> : null}
        </div>
      </form>
    </div>
  );
}

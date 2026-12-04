import type { Ctx } from "@/lib/server/ctx";
import { requireUser } from "@/lib/server/ctx";
import type { OperationInput } from "@/lib/operations";
import { HttpError, conflict, notFound, unprocessable } from "@/lib/server/http";
import { MAX_RECORDING_BYTES, isMp4, recordingStoragePath, safeFileName } from "@/lib/files";
import { requireManage, sessionForUser } from "./common";

const BUCKET = "recordings";

/** How long a page's link to a recording plays: a whole session, with time to pause and seek. */
export const WATCH_SECONDS = 12 * 60 * 60;

export type RecordingRow = { id: string; title: string; file_name: string; size_bytes: number; storage_path: string };

/** How long the check waits to read a stored video's first bytes before giving up for now. */
const HEAD_TIMEOUT_MS = 15_000;

/**
 * The first bytes of a stored file, read without downloading the rest: a recording can be
 * gigabytes, and the type check needs twelve bytes. Null when storage didn't answer in time, which
 * says nothing about the file, so the caller keeps it and asks for the check again.
 */
async function headOf(ctx: Ctx, path: string): Promise<Uint8Array | null> {
  const { data } = await ctx.admin.storage.from(BUCKET).createSignedUrl(path, 60);
  if (!data) return null;
  try {
    // no-store: Next.js must not hold the response for its data cache, which would read it whole.
    const res = await fetch(data.signedUrl, { headers: { Range: "bytes=0-15" }, cache: "no-store", signal: AbortSignal.timeout(HEAD_TIMEOUT_MS) });
    const reader = res.body?.getReader();
    if (!reader) return null;
    const out: number[] = [];
    while (out.length < 16) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      out.push(...value.slice(0, 16 - out.length));
    }
    await reader.cancel().catch(() => {});
    return Uint8Array.from(out);
  } catch {
    return null;
  }
}

/**
 * The browser uploads a recording itself, in resumable pieces, straight into the session's folder
 * (the storage rules let only the course's managers write there). This checks the stored file and
 * lists it. A file that fails the checks is deleted. The path is built here from the session and
 * the recording id, never taken from the browser.
 */
export async function registerRecording(ctx: Ctx, input: OperationInput<"register_recording">) {
  const session = await sessionForUser(ctx, input.session_id);
  await requireManage(ctx, session.course_id);
  const fileName = safeFileName(input.file_name);
  const path = recordingStoragePath({ organizationId: session.organization_id, courseId: session.course_id, sessionId: session.id }, input.recording_id, fileName);
  const folder = path.slice(0, path.lastIndexOf("/"));
  // Each step's time is logged (ids and timings only), so a slow check shows where it waited.
  const started = performance.now();
  const timings: Record<string, number> = {};
  const lap = (step: string) => (timings[step] = Math.round(performance.now() - started));
  const { data: listed } = await ctx.admin.storage.from(BUCKET).list(folder, { search: fileName });
  lap("listed");
  const stored = (listed ?? []).find((o) => o.name === fileName);
  if (!stored) throw notFound("The uploaded video wasn't found. Upload it again.");

  const size = Number((stored.metadata as { size?: number } | null)?.size ?? 0);
  const head = size && size <= MAX_RECORDING_BYTES ? await headOf(ctx, path) : new Uint8Array();
  lap("head_read");
  console.info("register_recording", { recording_id: input.recording_id, size, head_bytes: head?.length ?? null, ...timings });
  if (head === null) {
    // Storage didn't answer in time. The video stays stored, so the check can run again without
    // uploading it again.
    throw new HttpError(503, "The video is uploaded, but it couldn't be checked just now. Choose Check the video again.");
  }
  const problem = !size
    ? "The file is empty"
    : size > MAX_RECORDING_BYTES
      ? "Videos can be up to 2 GB"
      : !isMp4(fileName, head)
        ? "Upload an MP4 video, such as a Teams recording"
        : null;
  if (problem) {
    await ctx.admin.storage.from(BUCKET).remove([path]);
    throw unprocessable(problem);
  }

  const { data, error } = await ctx.db
    .from("recordings")
    .insert({
      id: input.recording_id,
      organization_id: session.organization_id,
      course_id: session.course_id,
      session_id: session.id,
      title: input.title,
      storage_path: path,
      file_name: fileName,
      size_bytes: size,
      created_by: ctx.user!.id,
    })
    .select("id, title, file_name, size_bytes")
    .single();
  if (error) {
    if (error.code === "23505") throw conflict("That upload was already added");
    await ctx.admin.storage.from(BUCKET).remove([path]);
    throw new Error(`record recording: ${error.message}`);
  }
  return { recording: data };
}

async function recordingToManage(ctx: Ctx, recordingId: string) {
  requireUser(ctx);
  const { data } = await ctx.db.from("recordings").select("id, course_id, storage_path").eq("id", recordingId).maybeSingle();
  if (!data) throw notFound("Recording not found");
  await requireManage(ctx, data.course_id);
  return data;
}

export async function updateRecording(ctx: Ctx, input: OperationInput<"update_recording">) {
  const rec = await recordingToManage(ctx, input.recording_id);
  const { data, error } = await ctx.db.from("recordings").update({ title: input.title }).eq("id", rec.id).select("id, title").single();
  if (error) throw new Error(`update recording: ${error.message}`);
  return { recording: data };
}

export async function removeRecording(ctx: Ctx, input: OperationInput<"remove_recording">) {
  const rec = await recordingToManage(ctx, input.recording_id);
  await ctx.db.storage.from(BUCKET).remove([rec.storage_path]);
  const { error } = await ctx.db.from("recordings").delete().eq("id", rec.id);
  if (error) throw new Error(`remove recording: ${error.message}`);
  return { removed: rec.id };
}

/**
 * A session's recordings the user may watch, each with a signed link to play it. Row Level Security
 * decides which rows come back, and the storage rules sign only those.
 */
export async function recordingsToWatch(ctx: Ctx, sessionId: string) {
  const { data: rows } = await ctx.db
    .from("recordings")
    .select("id, title, file_name, size_bytes, storage_path")
    .eq("session_id", sessionId)
    .order("created_at");
  const list = (rows ?? []) as RecordingRow[];
  if (!list.length) return [];
  const { data: signed } = await ctx.db.storage.from(BUCKET).createSignedUrls(list.map((r) => r.storage_path), WATCH_SECONDS);
  const urlOf = new Map((signed ?? []).filter((s) => s.signedUrl).map((s) => [s.path, s.signedUrl]));
  return list.map((r) => ({ id: r.id, title: r.title, size_bytes: r.size_bytes, url: urlOf.get(r.storage_path) ?? null }));
}

/** Removes the stored videos of a course or session that is being deleted. Its rows go with it. */
export async function removeStoredRecordings(ctx: Ctx, filter: { course_id?: string; session_id?: string }) {
  let query = ctx.db.from("recordings").select("storage_path");
  if (filter.course_id) query = query.eq("course_id", filter.course_id);
  if (filter.session_id) query = query.eq("session_id", filter.session_id);
  const { data } = await query;
  const paths = (data ?? []).map((r) => r.storage_path);
  if (paths.length) await ctx.db.storage.from(BUCKET).remove(paths);
}

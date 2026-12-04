import { beforeAll, describe, expect, it } from "vitest";
import { registerRecording, recordingsToWatch, removeRecording, updateRecording } from "@/lib/server/ops/recordings";
import { createSession } from "@/lib/server/ops/sessions";
import { deleteSession } from "@/lib/server/ops/editing";
import { recordingStoragePath } from "@/lib/files";
import { admin, seeded } from "./support/db";
import { ctxAs, statusOf, type TestCtx } from "./support/ctx";
import { openSession } from "./support/interview";

let ids: Awaited<ReturnType<typeof seeded>>;
let marcus: TestCtx;
beforeAll(async () => {
  ids = await seeded();
  marcus = await ctxAs("marcus");
});

/** The start of an MP4 file: an "ftyp" box, then some bytes. Enough for the type check. */
const MP4 = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, ...new Array(64).fill(0)]);

async function upload(ctx: TestCtx, sessionId: string, bytes: Uint8Array, fileName = "session-recording.mp4") {
  const id = crypto.randomUUID();
  const path = recordingStoragePath({ organizationId: ids.streamspace, courseId: ids.ime, sessionId }, id, fileName);
  const { error } = await ctx.db.storage.from("recordings").upload(path, bytes, { contentType: "video/mp4", upsert: false });
  return { id, path, fileName, error };
}

async function stored(path: string) {
  const folder = path.slice(0, path.lastIndexOf("/"));
  const { data } = await admin().storage.from("recordings").list(folder);
  return (data ?? []).map((o) => o.name);
}

describe("session recordings", () => {
  it("an instructor's MP4 plays for the course's learners and managers, and never for a sponsor or another organization", async () => {
    const s = await openSession("Recording watch");
    const up = await upload(marcus, s.id, MP4);
    expect(up.error).toBeNull();
    const { recording } = await registerRecording(marcus, { session_id: s.id, recording_id: up.id, file_name: up.fileName, title: "Session recording" });
    expect(recording).toMatchObject({ title: "Session recording", size_bytes: MP4.byteLength });

    const watched = await recordingsToWatch(await ctxAs("aisha"), s.id);
    expect(watched.map((r) => r.title)).toEqual(["Session recording"]);
    const res = await fetch(watched[0].url!, { headers: { Range: "bytes=0-7" } });
    expect([200, 206]).toContain(res.status);
    expect((await recordingsToWatch(marcus, s.id)).length).toBe(1);
    expect(await recordingsToWatch(await ctxAs("priya"), s.id)).toEqual([]);
    expect(await recordingsToWatch(await ctxAs("isla"), s.id)).toEqual([]);
    // Signing the stored file directly is refused to anyone the table hides it from.
    const { data: signed } = await (await ctxAs("priya")).db.storage.from("recordings").createSignedUrl(up.path, 60);
    expect(signed).toBeNull();
  });

  it("refuses and deletes a file that isn't an MP4, and a learner can neither upload nor register", async () => {
    const s = await openSession("Recording checks");
    const fake = await upload(marcus, s.id, new TextEncoder().encode("not a video at all, just some text"), "renamed.mp4");
    expect(await statusOf(registerRecording(marcus, { session_id: s.id, recording_id: fake.id, file_name: fake.fileName, title: "Fake" }))).toBe(422);
    expect(await stored(fake.path)).toEqual([]);

    const aisha = await ctxAs("aisha");
    const byLearner = await upload(aisha, s.id, MP4);
    expect(byLearner.error).not.toBeNull();
    const real = await upload(marcus, s.id, MP4);
    expect(await statusOf(registerRecording(aisha, { session_id: s.id, recording_id: real.id, file_name: real.fileName, title: "Mine" }))).toBe(403);
    expect(await statusOf(registerRecording(marcus, { session_id: s.id, recording_id: crypto.randomUUID(), file_name: "missing.mp4", title: "Missing" }))).toBe(404);
  });

  it("hides a draft session's recordings from learners", async () => {
    const { session } = await createSession(marcus, { course_id: ids.ime, title: "Recording draft", date: "2026-12-04", objectives: "" });
    const up = await upload(marcus, session.id, MP4);
    await registerRecording(marcus, { session_id: session.id, recording_id: up.id, file_name: up.fileName, title: "Draft recording" });
    expect(await recordingsToWatch(await ctxAs("aisha"), session.id)).toEqual([]);
    expect((await recordingsToWatch(marcus, session.id)).length).toBe(1);
  });

  it("renames and removes a recording; removing it, or deleting its session, deletes the stored video", async () => {
    const s = await openSession("Recording edits");
    const up = await upload(marcus, s.id, MP4);
    const { recording } = await registerRecording(marcus, { session_id: s.id, recording_id: up.id, file_name: up.fileName, title: "Part 1" });
    await updateRecording(marcus, { recording_id: recording.id, title: "Part 1: building the workflow" });
    expect((await recordingsToWatch(marcus, s.id))[0].title).toBe("Part 1: building the workflow");
    expect(await statusOf(removeRecording(await ctxAs("aisha"), { recording_id: recording.id }))).toBe(403);
    await removeRecording(marcus, { recording_id: recording.id });
    expect(await recordingsToWatch(marcus, s.id)).toEqual([]);
    expect(await stored(up.path)).toEqual([]);

    const { session } = await createSession(marcus, { course_id: ids.ime, title: "Recording session to delete", date: "2026-12-04", objectives: "" });
    const other = await upload(marcus, session.id, MP4);
    await registerRecording(marcus, { session_id: session.id, recording_id: other.id, file_name: other.fileName, title: "To go" });
    await deleteSession(marcus, { session_id: session.id });
    expect(await stored(other.path)).toEqual([]);
  });
});

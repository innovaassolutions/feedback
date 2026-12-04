import { handle } from "@/lib/server/route";
import { registerRecording } from "@/lib/server/ops/recordings";

// The check reads the stored video's first bytes from Storage and gives up after 15 seconds; this
// leaves room for that and for the listing, instead of the platform's shorter default.
export const maxDuration = 60;

export const POST = handle("register_recording", registerRecording, 201);

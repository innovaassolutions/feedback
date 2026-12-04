import { handle } from "@/lib/server/route";
import { registerRecording } from "@/lib/server/ops/recordings";

export const POST = handle("register_recording", registerRecording, 201);

import { handle } from "@/lib/server/route";
import { removeRecording, updateRecording } from "@/lib/server/ops/recordings";

export const POST = handle("update_recording", updateRecording);
export const DELETE = handle("remove_recording", removeRecording);

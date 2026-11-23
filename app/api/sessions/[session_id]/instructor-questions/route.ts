import { handle } from "@/lib/server/route";
import { addQuestion } from "@/lib/server/ops/questions";

export const POST = handle("add_question", addQuestion, 201);

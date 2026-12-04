import { expect, test } from "@playwright/test";
import { SEED_USERS } from "../lib/server/seed";
import { admin, signIn, waitForSignInLink } from "./support";

const COURSE = "/streamspace/ime-engineering";

test("the session page shows a join link and QR code that lead a signed-out learner through sign-in to the interview", async ({ page, browser }) => {
  await signIn(page, "dana", `${COURSE}/sessions/1`);
  const join = page.getByTestId("join-link");
  await expect(join).toBeVisible();
  await expect(page.getByTestId("join-qr").locator("svg")).toBeVisible();
  const url = await join.getByRole("link").getAttribute("href");
  expect(url).toMatch(/\/streamspace\/ime-engineering\/sessions\/1\/interview$/);

  const learner = await browser.newPage();
  await learner.goto(url!);
  await expect(learner).toHaveURL(/\/streamspace\/sign-in\?next=.*interview/);
  const sentAt = new Date();
  await learner.getByLabel("Email address").fill(SEED_USERS.elena.email);
  await learner.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(learner.getByText("a sign-in email is on its way")).toBeVisible();
  const link = await waitForSignInLink(SEED_USERS.elena.email, sentAt);
  await learner.goto(link);
  await expect(learner).toHaveURL(/\/streamspace\/ime-engineering\/sessions\/1\/interview$/);
  await expect(learner.getByText("Session 1: Rebuilding your first workflow")).toBeVisible();
});

test("an instructor creates a session, uploads a document and sees it read", async ({ page }) => {
  await signIn(page, "marcus", `${COURSE}/admin`);
  const title = `E2E session ${Date.now()}`;
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Date").fill("2026-12-11");
  await page.getByLabel("Objectives").fill("Try the admin pages.");
  await page.getByRole("button", { name: "Add session" }).click();
  const row = page.getByTestId("admin-sessions").getByRole("listitem").filter({ hasText: title });
  await expect(row).toContainText("Draft");
  await expect(row).toContainText("Only instructors can see it.");
  await row.getByRole("button", { name: "Show to learners" }).click();
  await expect(row).toContainText("Upcoming");
  await expect(row).toContainText("No documents yet");

  await row.getByRole("link", { name: new RegExp(title) }).click();
  await page.getByLabel("File").setInputFiles({
    name: "guide.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Guide\n\n## Link Generator\n\nUse the Link Generator to share results with your team members."),
  });
  await page.getByRole("button", { name: "Upload document" }).click();
  const list = page.getByTestId("document-list");
  await expect(list).toContainText("guide");
  await expect(list).toContainText("Ready", { timeout: 30_000 });
  await expect(page.getByTestId("brief-editor").getByLabel("Topics covered")).toHaveValue(/Link Generator/, { timeout: 30_000 });
});

test("a corrupt upload shows a failure message on the administration page", async ({ page }) => {
  await signIn(page, "marcus", `${COURSE}/admin/sessions/3`);
  await page.getByLabel("File").setInputFiles({ name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7 not a real pdf") });
  await page.getByLabel("Title").fill(`Broken ${Date.now()}`);
  await page.getByRole("button", { name: "Upload document" }).click();
  await expect(page.getByTestId("document-list").getByRole("alert").first()).toContainText("couldn't read this PDF", { timeout: 30_000 });
});

test("an instructor uploads a session recording, and a learner plays it on the session page", async ({ page, browser }) => {
  const db = admin();
  const { data: course } = await db.from("courses").select("id, organization_id").eq("slug", "ime-engineering").single();
  const number = 50000 + Math.floor(Math.random() * 9000);
  await db.from("sessions").insert({ organization_id: course!.organization_id, course_id: course!.id, number, title: "Recorded session", date: "2026-12-04", state: "open", opened_at: new Date().toISOString() });

  const instructor = await browser.newPage();
  await signIn(instructor, "marcus", `/streamspace/ime-engineering/admin/sessions/${number}`);
  const card = instructor.getByTestId("recordings-card");
  // The start of an MP4 file: enough for the app's type check, though not a playable video.
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, ...new Array(1024).fill(0)]);
  await card.getByLabel("Video").setInputFiles({ name: "session-recording.mp4", mimeType: "video/mp4", buffer: mp4 });
  await card.getByLabel("Recording title").fill("Full session");
  await card.getByRole("button", { name: "Upload video" }).click();
  await expect(card.getByTestId("recording-list")).toContainText("Full session", { timeout: 30_000 });

  await signIn(page, "chloe", `/streamspace/ime-engineering/sessions/${number}`);
  const rec = page.getByTestId("recording").filter({ hasText: "Full session" });
  await expect(rec.locator("video")).toHaveAttribute("src", /\/storage\/v1\/object\/sign\/recordings\//);
});

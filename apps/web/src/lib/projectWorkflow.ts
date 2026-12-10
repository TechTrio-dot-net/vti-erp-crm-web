/**
 * Production steps a project can follow, shared by the API and the website.
 *
 * A project has a type (the service sold), a number of items (videos, voice overs, pages…) and the steps every
 * item goes through. Each item gets one task per step, so items move independently: video 1 can be in edit while
 * video 2 is still being shot. The Kanban columns (To Do → In Progress → Review → Completed) apply to each task.
 */

/** Every step, in production order. Keys are stored on projects and tasks — never rename one. */
export const WORKFLOW_STEPS = [
  { key: "script",      label: "Script" },
  { key: "translation", label: "Translation" },
  { key: "shoot",       label: "Shoot" },
  { key: "recording",   label: "Recording" },
  { key: "dubbing",     label: "Dubbing" },
  { key: "video_edit",  label: "Video Edit" },
  { key: "audio_edit",  label: "Audio Edit" },
  { key: "mixing",      label: "Mixing" },
  { key: "design",      label: "Design" },
  { key: "development", label: "Development" },
  { key: "post",        label: "Post" },
  { key: "ads",         label: "Ads" },
  { key: "launch",      label: "Launch" },
] as const;

export type WorkflowStepKey = (typeof WORKFLOW_STEPS)[number]["key"];

export const STEP_LABELS: Record<string, string> = Object.fromEntries(WORKFLOW_STEPS.map((s) => [s.key, s.label]));

/**
 * Project types: the usual steps for each service and what one item is called.
 * `services` are the quotation service slugs that suggest this type.
 */
export const PROJECT_TYPES = [
  { key: "video",     label: "Video production", unit: "Video",      steps: ["script", "shoot", "video_edit"],   services: ["video-editing"] as string[] },
  { key: "editing",   label: "Video editing",    unit: "Video",      steps: ["video_edit"],                      services: ["video-edit"] },
  { key: "social",    label: "Social media",     unit: "Video",      steps: ["shoot", "video_edit", "post", "ads"], services: ["social-media-marketing", "social-media"] },
  { key: "voiceover", label: "Voice over",       unit: "Voice over", steps: ["script", "recording", "audio_edit"], services: ["voice-over"] },
  { key: "dubbing",   label: "Dubbing",          unit: "Video",      steps: ["translation", "dubbing", "mixing"], services: ["dubbing"] },
  { key: "website",   label: "Website",          unit: "Website",    steps: ["design", "development", "launch"], services: ["website"] },
] as const;

export type ProjectTypeKey = (typeof PROJECT_TYPES)[number]["key"];

export const MAX_ITEMS = 1000;

export const isStepKey = (key: unknown): key is WorkflowStepKey => typeof key === "string" && key in STEP_LABELS;

/** Steps in production order, whatever order they were saved in */
export const orderSteps = <T extends { key: string }>(steps: T[]) =>
  [...steps].sort((a, b) => WORKFLOW_STEPS.findIndex((s) => s.key === a.key) - WORKFLOW_STEPS.findIndex((s) => s.key === b.key));

/** "Shoot" for a single-item project, "Video 3 · Shoot" when there are several */
export function stepTaskTitle(step: string, itemNo: number, itemCount: number, unit: string): string {
  const label = STEP_LABELS[step] ?? step;
  return itemCount > 1 ? `${unit} ${itemNo} · ${label}` : label;
}

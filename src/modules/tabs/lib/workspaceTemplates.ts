import {
  loadWorkspaceTemplateEntries,
  writeWorkspaceTemplateLayout,
} from "@/modules/settings/store";
import { parseSessionLayout, type SessionLayout } from "./sessionLayout";

export type WorkspaceTemplate = {
  name: string;
  layout: SessionLayout;
};

export const WORKSPACE_TEMPLATE_NAME_MAX_LENGTH = 64;

function normalizeTemplateName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (!name || name.length > WORKSPACE_TEMPLATE_NAME_MAX_LENGTH) return null;
  return name;
}

export async function listWorkspaceTemplates(): Promise<WorkspaceTemplate[]> {
  const templates: WorkspaceTemplate[] = [];
  for (const [name, raw] of await loadWorkspaceTemplateEntries()) {
    if (normalizeTemplateName(name) !== name) continue;
    const layout = parseSessionLayout(raw);
    if (layout) templates.push({ name, layout });
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name));
}

/** A save replaces the layout of any template with the same trimmed name. */
export async function saveWorkspaceTemplate(
  name: string,
  layout: SessionLayout,
): Promise<void> {
  const key = normalizeTemplateName(name);
  if (!key) throw new Error("Invalid workspace template name");
  const parsed = parseSessionLayout(layout);
  if (!parsed) throw new Error("Invalid workspace template layout");
  await writeWorkspaceTemplateLayout(key, parsed);
}

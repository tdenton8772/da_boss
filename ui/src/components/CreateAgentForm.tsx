import { useState, useEffect } from "react";
import { useNavigate } from "react-router";
import { api, type CreateAgentData, type AgentTemplate, type ResolvedRef, type ModelsInfo } from "../api";
import { ModelSelect, EffortSelect, effortLevelsFor } from "./ModelPicker";
import { useAttachments, uploadAttachments, AttachButton, AttachmentChips } from "./Attachments";
import { X, GitBranch, Loader, CheckCircle } from "lucide-react";

/** What to call an agent that adopts a PR. Every adoption used to land on the
 *  dashboard as the template's own name, so a column of identical "PR Adopter"
 *  rows gave you nothing to pick from — the PR's title is what you actually
 *  recognize the work by. Truncated so it stays readable in a card. */
const PR_NAME_MAX = 56;
function prAgentName(r: ResolvedRef): string {
  if (r.kind !== "pr" || !r.prTitle) return "";
  const t = r.prTitle.trim();
  const title = t.length > PR_NAME_MAX ? `${t.slice(0, PR_NAME_MAX - 1).trimEnd()}…` : t;
  return `PR #${r.prNumber}: ${title}`;
}

export function CreateAgentForm({
  onCreated,
  onClose,
}: {
  onCreated: () => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<CreateAgentData>({
    name: "",
    prompt: "",
    cwd: "",
    priority: "medium",
    // model/effort are filled from the server's 'agent' role default once
    // /api/models loads; left unset, the server applies that default itself.
    repo_url: "",
    repo_ref: "",
    branch_type: "feat",
    issue_id: "",
  });
  const [autoStart, setAutoStart] = useState(true);
  // Work locally: create the change with no agent run and start the repo's dev
  // environment for it, then open the change's page (where the env panel lives).
  const [localDev, setLocalDev] = useState(false);
  // Screenshots / example files for the task — uploaded once the agent exists,
  // before it starts, so its first turn has them.
  const att = useAttachments();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [models, setModels] = useState<ModelsInfo | null>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<AgentTemplate | null>(null);
  // "Adopt an existing PR/branch": raw input, the resolved head branch, and status.
  const [adopt, setAdopt] = useState("");
  const [resolved, setResolved] = useState<ResolvedRef | null>(null);
  const [adoptError, setAdoptError] = useState("");
  const [resolving, setResolving] = useState(false);

  // A name is not yet "the user's" while it is blank or still a template's own
  // default — only those get replaced by the PR title. Anything typed is left alone.
  const isTemplateName = (name: string): boolean => {
    const n = name.trim();
    return !n || templates.some((t) => t.name === n);
  };

  // Resolve the typed PR/branch reference against the remote. Returns the resolved
  // ref, or null (with adoptError set) if it doesn't validate. No-op when blank.
  const resolveAdopt = async (): Promise<ResolvedRef | null> => {
    const ref = adopt.trim();
    if (!ref) { setResolved(null); setAdoptError(""); return null; }
    if (!form.repo_url?.trim()) { setAdoptError("Enter a Repo URL first."); setResolved(null); return null; }
    setResolving(true);
    setAdoptError("");
    try {
      const r = await api.resolveRef(form.repo_url.trim(), ref);
      setResolved(r);
      // Name it after the PR — but never clobber a name the user made their own.
      const prName = prAgentName(r);
      if (prName) setForm((f) => (isTemplateName(f.name) ? { ...f, name: prName } : f));
      return r;
    } catch (err) {
      setResolved(null);
      setAdoptError(err instanceof Error ? err.message : "Couldn't resolve that reference.");
      return null;
    } finally {
      setResolving(false);
    }
  };

  useEffect(() => {
    api.getTemplates().then(setTemplates).catch(() => {});
    api.getModels().then((info) => {
      setModels(info);
      const d = info.defaults.agent;
      setForm((f) => (f.model ? f : { ...f, model: d?.model ?? undefined, effort: d?.effort ?? undefined }));
    }).catch(() => {});
    // Prefill repo from the admin-configured default (only if the user hasn't typed one).
    api.getSettings().then((s) => {
      if (s.default_repo_url || s.default_repo_ref) {
        setForm((f) => ({
          ...f,
          repo_url: f.repo_url || s.default_repo_url || "",
          repo_ref: f.repo_ref || s.default_repo_ref || "",
        }));
      }
    }).catch(() => {});
  }, []);

  const applyTemplate = (template: AgentTemplate) => {
    setSelectedTemplate(template);
    setForm({
      ...form,
      // Picking the template after pasting the PR must not undo the PR name —
      // people do it in either order.
      name: (resolved && prAgentName(resolved)) || template.name,
      prompt: template.prompt,
      priority: template.priority,
      model: template.model,
      effort: template.effort ?? undefined,
      max_turns: template.max_turns || undefined,
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    // If an adopt reference was typed, it must resolve before we can submit —
    // re-resolve if the input changed since the last check (resolved cleared).
    let adoption = resolved;
    if (adopt.trim() && !adoption) {
      adoption = await resolveAdopt();
      if (!adoption) { setError("Fix the 'Adopt existing PR or branch' field before creating."); return; }
    }
    setSubmitting(true);
    try {
      // Name the payload from `adoption` directly, NOT from whatever setForm did.
      // When the ref resolves here (typed a PR and hit Create without pressing
      // Resolve), resolveAdopt's setForm has not been applied yet — reading
      // form.name on this line would still see the template's "PR Adopter".
      const adoptedName = adoption && isTemplateName(form.name) ? prAgentName(adoption) : "";
      const base: CreateAgentData = adoption
        ? { ...form, name: adoptedName || form.name, branch: adoption.branch, adopted_ref: adoption.adoptedRef }
        : form;
      const payload: CreateAgentData = localDev
        ? { ...base, local_dev: true, prompt: base.prompt.trim() || "(local work — developed against a dev environment, no agent run)" }
        : base;
      if (localDev && !payload.repo_url?.trim()) { setError("Working locally needs a Repo URL."); return; }
      const agent = (await api.createAgent(payload)) as { id: string; dev_env_error?: string | null };
      if (att.files.length) {
        try {
          await uploadAttachments(agent.id, att.files);
        } catch (e) {
          // The agent exists but isn't started: say so, and open it so the files can be re-added there.
          setError(`Created the agent, but ${e instanceof Error ? e.message : "an upload failed"} — it wasn't started.`);
          onCreated();
          navigate(`/agent/${agent.id}`);
          return;
        }
      }
      if (localDev) {
        onCreated();
        // The env panel on the change's page shows progress — or the reason it
        // couldn't start, with a Restart button.
        navigate(`/agent/${agent.id}`);
        return;
      }
      if (autoStart) {
        await api.startAgent(agent.id);
      }
      onCreated();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create agent");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <form
        onSubmit={handleSubmit}
        className="bg-gray-900 border border-gray-800 rounded-lg p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-gray-100">New Agent</h2>
          <button type="button" onClick={onClose} className="text-gray-500 hover:text-gray-300">
            <X size={20} />
          </button>
        </div>

        <div className="space-y-3">
          {/* Template Selector */}
          {templates.length > 0 && (
            <div>
              <label className="block text-sm text-gray-400 mb-2">Template (optional)</label>
              <div className="grid grid-cols-2 gap-2 mb-3">
                {templates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => applyTemplate(template)}
                    className={`p-2 rounded border text-left text-sm transition-colors ${
                      selectedTemplate?.id === template.id
                        ? "bg-blue-900/30 border-blue-700 text-blue-200"
                        : "bg-gray-800 border-gray-700 text-gray-300 hover:border-gray-600"
                    }`}
                  >
                    <div className="font-medium">{template.name}</div>
                    <div className="text-xs opacity-75 mt-1">{template.description}</div>
                  </button>
                ))}
              </div>
              {selectedTemplate && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedTemplate(null);
                    const d = models?.defaults.agent;
                    setForm({ name: "", prompt: "", cwd: "", priority: "medium", model: d?.model ?? undefined, effort: d?.effort ?? undefined });
                  }}
                  className="text-xs text-gray-500 hover:text-gray-400"
                >
                  Clear template
                </button>
              )}
            </div>
          )}
          <Field
            label="Name"
            value={form.name}
            onChange={(v) => setForm((f) => ({ ...f, name: v }))}
            placeholder="auth-refactor"
            required
          />
          <div>
            <label className="block text-sm text-gray-400 mb-1">Prompt</label>
            <textarea
              value={form.prompt}
              onChange={(e) =>
                setForm((f) => ({ ...f, prompt: e.target.value }))
              }
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 h-24 resize-y"
              placeholder={localDev ? "What you're working on (optional — no agent reads it)" : "Implement the auth module..."}
              required={!localDev}
              onPaste={att.onPaste}
            />
          </div>
          <div {...att.dropProps}
            className={`rounded border border-dashed px-3 py-2 ${att.dragging ? "border-blue-500 bg-blue-950/20" : "border-gray-700"}`}>
            <div className="flex items-center gap-3">
              <AttachButton onFiles={att.add} />
              <span className="text-xs text-gray-500">
                Attach screenshots or example files — or paste / drop them here. The agent gets them in{" "}
                <code className="text-gray-400">/work/.daboss/uploads</code> and is told to read them.
              </span>
            </div>
            {att.files.length > 0 && <div className="mt-2"><AttachmentChips files={att.files} onRemove={att.remove} /></div>}
          </div>
          <div>
            <label className="block text-sm text-gray-400 mb-1">
              Repo URL <span className="text-gray-600">(optional)</span>
            </label>
            <input
              type="text"
              value={form.repo_url}
              onChange={(e) => setForm((f) => ({ ...f, repo_url: e.target.value }))}
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 font-mono"
              placeholder="https://github.com/org/repo.git"
            />
            <div className="flex gap-2 mt-2">
              <input
                type="text"
                value={form.repo_ref}
                onChange={(e) => setForm((f) => ({ ...f, repo_ref: e.target.value }))}
                className="w-40 bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 font-mono"
                placeholder="base ref (main)"
              />
              <select
                value={form.branch_type}
                onChange={(e) => setForm((f) => ({ ...f, branch_type: e.target.value }))}
                className="bg-gray-800 border border-gray-700 rounded px-2 py-2 text-gray-100 text-sm focus:outline-none focus:border-blue-500"
              >
                {["feat", "fix", "chore", "docs", "refactor", "test"].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              <input
                type="text"
                value={form.issue_id}
                onChange={(e) => setForm((f) => ({ ...f, issue_id: e.target.value }))}
                className="w-28 bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 font-mono"
                placeholder="issue #"
              />
            </div>
            <p className="text-xs text-gray-600 mt-1">
              {resolved ? (
                <>
                  Branch: <code className="text-amber-300">{resolved.branch}</code>{" "}
                  — <span className="text-amber-300">adopted</span>, overrides the computed name above.
                </>
              ) : (
                <>
                  Branch: <code className="text-gray-400">{form.branch_type}/&lt;you&gt;/{form.issue_id ? `${form.issue_id}-` : ""}&lt;name&gt;</code>{" "}
                  — belongs to the work, continued across runs.
                </>
              )}
            </p>

            {/* Adopt an existing PR/branch — a full branch override + findOpenPr */}
            <div className="mt-3 border-t border-gray-800 pt-3">
              <label className="block text-sm text-gray-400 mb-1">
                <GitBranch size={13} className="inline mr-1 -mt-0.5" />
                Adopt existing PR or branch <span className="text-gray-600">(optional)</span>
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={adopt}
                  onChange={(e) => { setAdopt(e.target.value); setResolved(null); setAdoptError(""); }}
                  onBlur={resolveAdopt}
                  className="flex-1 bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 font-mono"
                  placeholder="PR #17, a PR URL, or fix/audit-alerts"
                />
                <button
                  type="button"
                  onClick={resolveAdopt}
                  disabled={resolving || !adopt.trim()}
                  className="px-3 py-2 bg-gray-800 hover:bg-gray-700 disabled:opacity-40 border border-gray-700 rounded text-gray-300 text-sm whitespace-nowrap"
                >
                  {resolving ? <Loader size={14} className="animate-spin" /> : "Check"}
                </button>
              </div>
              {resolved && (
                <p className="text-xs text-green-400 mt-1 flex items-center gap-1">
                  <CheckCircle size={12} />
                  {resolved.kind === "pr"
                    ? <>Adopting <span className="font-medium">PR #{resolved.prNumber}</span> → branch <code className="text-green-300">{resolved.branch}</code>{resolved.prTitle ? ` — ${resolved.prTitle}` : ""}</>
                    : <>Adopting branch <code className="text-green-300">{resolved.branch}</code></>}
                </p>
              )}
              {adoptError && <p className="text-xs text-red-400 mt-1">{adoptError}</p>}
              <p className="text-xs text-gray-600 mt-1">
                The agent pushes onto this existing branch instead of creating one. It must push at
                least one commit for PR adoption to take effect (the PR is picked up on push).
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-sm text-gray-400 mb-1">
                Priority
              </label>
              <select
                value={form.priority}
                onChange={(e) =>
                  setForm((f) => ({ ...f, priority: e.target.value }))
                }
                className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm"
              >
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
            <div>
              <label className="block text-sm text-gray-400 mb-1">Model</label>
              {models ? (
                <ModelSelect
                  info={models}
                  value={form.model ?? null}
                  onChange={(model) =>
                    setForm((f) => ({
                      ...f,
                      model: model ?? undefined,
                      // drop an effort the new model can't take
                      effort: f.effort && effortLevelsFor(models, model).includes(f.effort) ? f.effort : undefined,
                    }))
                  }
                />
              ) : (
                <select disabled className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-500 text-sm">
                  <option>Server default</option>
                </select>
              )}
            </div>
            <div>
              <label className="block text-sm text-gray-400 mb-1">Effort</label>
              {models ? (
                <EffortSelect
                  info={models}
                  model={form.model ?? null}
                  value={form.effort ?? null}
                  onChange={(effort) => setForm((f) => ({ ...f, effort: effort ?? undefined }))}
                />
              ) : (
                <select disabled className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-500 text-sm">
                  <option>Server default</option>
                </select>
              )}
            </div>
          </div>

          <div>
            <label className="block text-sm text-gray-400 mb-1">
              Pod size <span className="text-gray-600">(resources)</span>
            </label>
            <select
              value={form.size || ""}
              onChange={(e) => setForm((f) => ({ ...f, size: e.target.value || undefined }))}
              className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm"
            >
              <option value="">Auto — supervisor sizes it</option>
              <option value="s">S — review, docs, small edits</option>
              <option value="m">M — normal change + tests</option>
              <option value="l">L — builds, dep compiles, apt</option>
              <option value="xl">XL — heavy builds / big suites</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Max Turns"
              type="number"
              value={form.max_turns?.toString() || ""}
              onChange={(v) =>
                setForm((f) => ({
                  ...f,
                  max_turns: v ? parseInt(v) : undefined,
                }))
              }
              placeholder="20"
            />
            <Field
              label="Max Budget ($)"
              type="number"
              value={form.max_budget_usd?.toString() || ""}
              onChange={(v) =>
                setForm((f) => ({
                  ...f,
                  max_budget_usd: v ? parseFloat(v) : undefined,
                }))
              }
              placeholder="5.00"
            />
          </div>

          <label className="flex items-start gap-2 text-sm text-gray-400">
            <input
              type="checkbox"
              checked={localDev}
              onChange={(e) => setLocalDev(e.target.checked)}
              className="rounded bg-gray-800 border-gray-700 mt-0.5"
            />
            <span>
              Work locally — no agent run
              <span className="block text-xs text-gray-600">
                Starts the repo's dev environment (<code>.daboss/dev.yaml</code>) on this branch for you and your
                local Claude; hand it back for checks + review when done.
              </span>
            </span>
          </label>
          {!localDev && (
            <label className="flex items-center gap-2 text-sm text-gray-400">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
                className="rounded bg-gray-800 border-gray-700"
              />
              Start immediately
            </label>
          )}
        </div>

        {error && <p className="text-red-400 text-sm mt-3">{error}</p>}

        <button
          type="submit"
          disabled={submitting}
          className="w-full mt-4 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 text-white font-medium rounded px-4 py-2"
        >
          {submitting ? "Creating..." : localDev ? "Create + start dev environment" : "Create Agent"}
        </button>
      </form>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  required,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  required?: boolean;
  type?: string;
}) {
  return (
    <div>
      <label className="block text-sm text-gray-400 mb-1">{label}</label>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500"
        placeholder={placeholder}
        required={required}
      />
    </div>
  );
}

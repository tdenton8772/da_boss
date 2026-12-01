import { useState, useEffect, useCallback } from "react";
import { ShieldCheck, Trash2 } from "lucide-react";
import { api, type RepoPolicy, type DeployApproval } from "../api";
import { useToastHelpers } from "./Toast";

/**
 * Deploy approval per repo: the most a repo may do without a person. Set here by an
 * admin, never in the repo's pipeline file (which anyone who can push could edit).
 * Every repo not listed is 'required'. Members see the list (so they can tell why a
 * run waits); only admins change it. Every change is audited.
 */
export function DeployApprovalPanel() {
  const toast = useToastHelpers();
  const [isAdmin, setIsAdmin] = useState(false);
  const [repos, setRepos] = useState<RepoPolicy[]>([]);
  const [repoUrl, setRepoUrl] = useState("");
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(() => {
    api.listRepoPolicies().then((r) => setRepos(r.repos)).catch(() => {});
  }, []);
  useEffect(() => {
    api.me().then((res) => setIsAdmin(res.user?.role === "admin")).catch(() => {});
    refresh();
  }, [refresh]);

  const set = async (url: string, approval: DeployApproval) => {
    if (approval === "not_required" && !confirm(
      `Let da_boss run ${url} without a person?\n\nIts phases run as the pipeline file's gate: says, on_push phases run on every push to main, and tokens listed for it can start deploys.`
    )) return;
    setSaving(true);
    try {
      await api.setRepoPolicy(url, approval);
      toast.success(`${url}: ${approval === "required" ? "a person approves" : "no person needed"}`);
      setRepoUrl("");
      refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const clear = async (url: string) => {
    try {
      await api.clearRepoPolicy(url);
      toast.success(`${url}: back to the default (a person approves)`);
      refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't clear it");
    }
  };

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-6 mb-6">
      <h2 className="text-lg font-semibold text-gray-100 mb-2 flex items-center gap-2">
        <ShieldCheck size={18} /> Deploy approval
      </h2>
      <p className="text-gray-400 text-sm mb-4">
        Every repo needs a person's approval for every phase except its tests, unless an admin lists it here as
        <code className="text-gray-300 mx-1">not_required</code>. A repo's pipeline file can ask for more approval
        (<code className="text-gray-300">gate: human</code>), never less.
      </p>

      {repos.length === 0 ? (
        <p className="text-sm text-gray-600 mb-4">No repo is set: all of them need a person.</p>
      ) : (
        <div className="space-y-2 mb-4">
          {repos.map((r) => (
            <div key={r.repo_key} className="flex items-center justify-between gap-3 rounded border border-gray-700 bg-gray-800/40 px-3 py-2 text-sm">
              <div className="min-w-0">
                <code className="text-gray-200 break-all">{r.repo_key}</code>
                <div className="text-xs text-gray-500 mt-0.5">
                  {r.updated_by ? `set by ${r.updated_by}` : "set"} · {new Date(r.updated_at).toLocaleString()}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isAdmin ? (
                  <select
                    value={r.deploy_approval}
                    disabled={saving}
                    onChange={(e) => set(r.repo_key, e.target.value as DeployApproval)}
                    className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100 text-sm"
                  >
                    <option value="required">required</option>
                    <option value="not_required">not_required</option>
                  </select>
                ) : (
                  <span className={r.deploy_approval === "not_required" ? "text-amber-300" : "text-gray-300"}>{r.deploy_approval}</span>
                )}
                {isAdmin && (
                  <button onClick={() => clear(r.repo_key)} title="Back to the default (required)" className="text-gray-500 hover:text-red-400 p-1">
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {isAdmin && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/org/repo"
            className="flex-1 bg-gray-800 border border-gray-700 rounded px-3 py-2 text-gray-100 text-sm placeholder-gray-500 focus:outline-none focus:border-blue-500 font-mono"
          />
          <button
            disabled={saving || !repoUrl.trim()}
            onClick={() => set(repoUrl.trim(), "not_required")}
            className="bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white rounded px-4 py-2 text-sm"
          >
            Allow without a person
          </button>
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from "preact/hooks";
import { saveSecrets, type Project, type Secret } from "#ext/lib/projects.js";
import { getLocal, setLocal } from "#ext/lib/storage.js";
import { hostSuggestions, uniqueByName, withHosts } from "./helpers.js";
import type { Mutate } from "./useProjectSecrets.js";

export function useHostSuggestions({
  orgId,
  project,
  all,
  writable,
  mutate,
}: {
  orgId: string;
  project: Project;
  all: Secret[];
  writable: (envId: string) => boolean;
  mutate: Mutate;
}) {
  const [dismissed, setDismissed] = useState<string[] | null>(null);
  useEffect(() => {
    setDismissed(null);
    void getLocal().then((local) =>
      setDismissed(local.dismissedHostSuggestions?.[project.id] ?? []),
    );
  }, [project.id]);

  const suggested = hostSuggestions(all, writable);
  const suggestedNames = uniqueByName(suggested);
  const visible =
    dismissed !== null && suggested.some((entry) => !dismissed.includes(entry.secret.id));
  const applySuggestions = () =>
    void mutate(
      () =>
        saveSecrets(
          orgId,
          project,
          suggested.map((entry) => withHosts(entry.secret, entry.hosts)),
        ),
      "console.agent_hosts_applied",
      suggested.map((entry) => entry.secret.id),
    );
  const dismissSuggestions = () => {
    const ids = suggested.map((entry) => entry.secret.id);
    setDismissed(ids);
    void getLocal().then((local) =>
      setLocal({
        dismissedHostSuggestions: { ...local.dismissedHostSuggestions, [project.id]: ids },
      }),
    );
  };
  return { suggestedNames, visible, applySuggestions, dismissSuggestions };
}

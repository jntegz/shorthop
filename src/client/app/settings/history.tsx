// Settings → Links → Link history: how long deleted links can be brought back
// and earlier versions are kept. Links themselves are never deleted by time.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { daysText, DELETED_DAYS, VERSION_DAYS, type HistoryPolicy } from "../../../shared/history";
import { api, call, keys } from "../../api";
import { SETTINGS_HELP } from "../../lib/help";
import { Button, Notice, Select } from "../ui";
import { SettingsSection } from "./common";

const FOREVER = "forever";
const options = (days: readonly number[]) => [...days.map((d) => ({ value: String(d), label: daysText(d) })), { value: FOREVER, label: "Forever" }];
/** The option someone picked, back as days; null for "Forever". */
const picked = <T extends number>(days: readonly T[], value: string): T | null => days.find((d) => String(d) === value) ?? null;
const shorter = (now: number | null, before: number | null) => now !== null && (before === null || now < before);

export function HistorySection({ history, canChange }: { history: HistoryPolicy; canChange: boolean }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(history);
  const save = useMutation({
    mutationFn: () => call(api.settings.history.$put({ json: draft })),
    onSuccess: () => {
      toast.success("Link history saved");
      void qc.invalidateQueries({ queryKey: keys.settings });
      void qc.invalidateQueries({ queryKey: keys.deleted });
    },
    onError: (e) => toast.error(e.message),
  });
  const dirty = draft.deletedDays !== history.deletedDays || draft.versionDays !== history.versionDays;
  const drops = shorter(draft.deletedDays, history.deletedDays) || shorter(draft.versionDays, history.versionDays);

  return (
    <SettingsSection id="link-history" title="Link history" sub="How far back you can go. Links are only deleted when someone deletes them." help={SETTINGS_HELP.history}>
      <div className="settings-stack">
        <Select
          id="history-deleted"
          label="A deleted link can be restored for"
          hint="After that its history is removed for good. Its click statistics stay."
          value={draft.deletedDays === null ? FOREVER : String(draft.deletedDays)}
          onChange={(e) => setDraft({ ...draft, deletedDays: picked(DELETED_DAYS, e.target.value) })}
          options={options(DELETED_DAYS)}
          disabled={!canChange}
        />
        <Select
          id="history-versions"
          label="Earlier versions of a link are kept for"
          hint="A link’s latest version is always kept."
          value={draft.versionDays === null ? FOREVER : String(draft.versionDays)}
          onChange={(e) => setDraft({ ...draft, versionDays: picked(VERSION_DAYS, e.target.value) })}
          options={options(VERSION_DAYS)}
          disabled={!canChange}
        />
        {drops ? <Notice tone="warn">This is shorter than now. What is older gets deleted at the next daily cleanup, at 02:00 UTC, and can’t be brought back after that.</Notice> : null}
        {canChange ? (
          <div className="settings-actions">
            <Button disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
              Save history settings
            </Button>
          </div>
        ) : (
          <p className="settings-note">Only admins can change this.</p>
        )}
      </div>
    </SettingsSection>
  );
}

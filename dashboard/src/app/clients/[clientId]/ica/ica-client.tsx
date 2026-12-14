"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createIcaRun, downloadIcaFile, getIcaRuns, IcaRun, retryIcaRun } from "@/lib/api";
import { useCanEdit } from "@/lib/use-can-edit";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// ICA Intelligence System (2026-12-11): make the questionnaire link for the
// client, follow each run, and download the finished ICA.
const STATUS: Record<IcaRun["status"], { label: string; note: string }> = {
  awaiting_form: { label: "Waiting for the client", note: "Send the client this link. Nothing happens until they submit it." },
  intake: { label: "Reading answers", note: "Writing the clarification questions." },
  questions_scheduled: { label: "Questions scheduled", note: "Follow-up questions are written and go to the client's Slack channel at 10 AM ET the day after they sent the form." },
  questions_pending_approval: { label: "Questions waiting for approval", note: "The follow-up questions are a draft in the gcg- channel. They go to the client after someone presses Approve & send." },
  awaiting_answers: { label: "Questions sent", note: "Clarification questions are in the client's Slack channel, waiting for answers." },
  generating: { label: "Writing the ICA", note: "Parts 1-4, each checked by the Head Boss. Usually 30-60 minutes." },
  done: { label: "Done", note: "PDF + Markdown were posted in the team channel." },
  failed: { label: "Stopped", note: "Something went wrong. Restart picks up where it stopped." },
};

function fmt(ts: string | null) {
  return ts ? new Date(ts).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET" : "";
}

export function IcaClient({ clientId }: { clientId: string }) {
  const qc = useQueryClient();
  const canEdit = useCanEdit(clientId);
  const [copied, setCopied] = useState<string | null>(null);
  const { data, isLoading } = useQuery({
    queryKey: ["ica", clientId],
    queryFn: () => getIcaRuns(clientId),
    refetchInterval: 30_000,
  });
  const create = useMutation({
    mutationFn: () => createIcaRun(clientId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ica", clientId] }),
  });
  const retry = useMutation({
    mutationFn: (runId: string) => retryIcaRun(clientId, runId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ica", clientId] }),
  });

  const copy = (url: string) => {
    navigator.clipboard.writeText(url);
    setCopied(url);
    setTimeout(() => setCopied(null), 2000);
  };

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">ICA</h1>
          <p className="text-sm text-muted-foreground">
            The client fills in the questionnaire, answers up to 10 follow-up questions in their Slack channel, and the full ICA
            (PDF + Markdown) lands in the team channel.
          </p>
        </div>
        {canEdit && (
          <Button onClick={() => create.mutate()} disabled={create.isPending}>
            {create.isPending ? "Creating..." : "New questionnaire link"}
          </Button>
        )}
      </div>

      {isLoading && <Skeleton className="h-32 w-full" />}
      {data && data.length === 0 && (
        <Card className="px-4 py-8">
          <CardContent className="px-0 text-center text-sm text-muted-foreground">No ICA questionnaire yet for this client.</CardContent>
        </Card>
      )}

      {data?.map((r) => (
        <Card key={r.id} className="px-4 py-4">
          <CardContent className="flex flex-col gap-3 px-0">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={r.status === "done" ? "default" : r.status === "failed" ? "destructive" : "secondary"}>{STATUS[r.status].label}</Badge>
              <span className="text-xs text-muted-foreground">Created {fmt(r.created_at)}</span>
              {r.status === "questions_scheduled" && r.questions_send_at && <span className="text-xs text-muted-foreground">Sending {fmt(r.questions_send_at)}</span>}
              {r.status === "generating" && <span className="text-xs text-muted-foreground">{r.parts_done} of 4 parts written</span>}
            </div>
            <p className="text-sm text-muted-foreground">{STATUS[r.status].note}</p>
            {r.status === "awaiting_form" && (
              <div className="flex flex-wrap items-center gap-2">
                <code className="max-w-full truncate rounded bg-muted px-2 py-1 text-xs">{r.form_url}</code>
                <Button size="sm" variant="outline" onClick={() => copy(r.form_url)}>
                  {copied === r.form_url ? "Copied" : "Copy link"}
                </Button>
              </div>
            )}
            {r.respondent && <p className="text-xs text-muted-foreground">Questionnaire by {r.respondent} on {fmt(r.submitted_at)}</p>}
            {r.answered_by && <p className="text-xs text-muted-foreground">Follow-up questions answered by {r.answered_by} on {fmt(r.answered_at)}</p>}
            {r.questions && r.questions.length > 0 && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground">Follow-up questions ({r.questions.length})</summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5">
                  {r.questions.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ol>
              </details>
            )}
            {r.error && r.status === "failed" && <p className="text-xs text-destructive">{r.error}</p>}
            <div className="flex flex-wrap gap-2">
              {r.status === "done" && (
                <>
                  <Button size="sm" onClick={() => downloadIcaFile(clientId, r.id, "pdf", "ICA.pdf")}>Download PDF</Button>
                  <Button size="sm" variant="outline" onClick={() => downloadIcaFile(clientId, r.id, "md", "ICA.md")}>Download Markdown</Button>
                </>
              )}
              {r.status === "failed" && canEdit && (
                <Button size="sm" variant="outline" onClick={() => retry.mutate(r.id)} disabled={retry.isPending}>Restart</Button>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

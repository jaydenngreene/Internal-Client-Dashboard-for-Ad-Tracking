"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getPublicIcaForm, submitPublicIcaForm } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";

// The client-facing ICA questionnaire (2026-12-11). No login: the link's token
// is the credential. Answers are kept in this browser as they type, so the
// client can close the tab and finish later. After sending, GCG's system asks
// a few follow-up questions in the client's Slack channel.
export function IcaFormClient({ token }: { token: string }) {
  const storageKey = `ica-draft:${token}`;
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["public-ica", token],
    queryFn: () => getPublicIcaForm(token),
    retry: false,
  });
  // The fields only render after the form loads in the browser, so reading the
  // saved draft on first render is safe.
  const [draft] = useState<{ answers?: Record<string, string>; name?: string }>(() => {
    if (typeof window === "undefined") return {};
    try {
      return JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    } catch {
      return {};
    }
  });
  const [answers, setAnswers] = useState<Record<string, string>>(draft.answers ?? {});
  const [name, setName] = useState(draft.name ?? "");

  useEffect(() => {
    localStorage.setItem(storageKey, JSON.stringify({ answers, name }));
  }, [answers, name, storageKey]);

  const total = useMemo(() => data?.sections.reduce((n, s) => n + s.questions.length, 0) ?? 0, [data]);
  const answered = Object.values(answers).filter((v) => v.trim()).length;

  const send = useMutation({
    mutationFn: () => submitPublicIcaForm(token, name, answers),
    onSuccess: () => localStorage.removeItem(storageKey),
  });

  return (
    <div className="min-h-screen bg-muted/30">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-10">
        <header className="flex flex-col gap-2">
          <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Greene Consulting Group</p>
          <h1 className="text-2xl font-semibold">ICA Questionnaire{data ? `: ${data.clientName}` : ""}</h1>
          <p className="text-sm text-muted-foreground">
            Please answer every question as thoroughly as you can. There are no wrong answers: the more detail you give, the
            sharper your strategy. Your answers save in this browser as you type, so you can come back and finish later.
          </p>
        </header>

        {isLoading && <Skeleton className="h-64 w-full" />}
        {isError && (
          <div className="rounded-lg border bg-background p-6 text-sm text-muted-foreground">
            {(error as Error).message === "This link is not valid"
              ? "This link isn't valid. Ask your GCG contact for a new one."
              : "Couldn't load the questionnaire right now. Please try again in a minute."}
          </div>
        )}

        {data && (data.submitted || send.isSuccess) && (
          <div className="rounded-lg border bg-background p-6">
            <h2 className="text-lg font-semibold">Thank you! Your answers are in.</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              We&apos;re reading them now. In a few minutes you&apos;ll get a handful of quick follow-up questions in your Slack
              channel with us. Once those are answered, we build your full customer profile.
            </p>
          </div>
        )}

        {data && !data.submitted && !send.isSuccess && (
          <form
            className="flex flex-col gap-6"
            onSubmit={(e) => {
              e.preventDefault();
              send.mutate();
            }}
          >
            {data.sections.map((s, si) => (
              <section key={s.title} className="flex flex-col gap-4 rounded-lg border bg-background p-5">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Section {si + 1}</p>
                  <h2 className="text-lg font-semibold">{s.title}</h2>
                  <p className="text-sm text-muted-foreground">{s.intro}</p>
                </div>
                {s.questions.map((q) => (
                  <label key={q.id} className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      {q.id.replace("q", "Q")}. {q.label}
                    </span>
                    <span className="text-xs text-muted-foreground">{q.help}</span>
                    <textarea
                      className="min-h-24 rounded-md border bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      value={answers[q.id] ?? ""}
                      maxLength={8000}
                      onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
                    />
                  </label>
                ))}
              </section>
            ))}

            <section className="sticky bottom-0 flex flex-col gap-3 rounded-lg border bg-background p-5 shadow-sm sm:flex-row sm:items-end">
              <label className="flex flex-1 flex-col gap-1.5">
                <span className="text-sm font-medium">Your name</span>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="First and last name" required />
              </label>
              <div className="flex flex-col items-start gap-1 sm:items-end">
                <span className="text-xs text-muted-foreground">
                  {answered} of {total} answered
                </span>
                <Button type="submit" disabled={send.isPending || answered < 5 || !name.trim()}>
                  {send.isPending ? "Sending..." : "Send answers"}
                </Button>
              </div>
            </section>
            {send.isError && <p className="text-sm text-destructive">{(send.error as Error).message}</p>}
          </form>
        )}
      </div>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, ExternalLink, Film, ImageIcon, Link2, Loader2, Trash2, Upload, Wand2 } from "lucide-react";
import { ClientKicker } from "@/components/client-kicker";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { SettingsCard } from "@/components/settings-ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { FieldLabel } from "@/components/ui/field-label";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useCanEdit } from "@/lib/use-can-edit";
import { cn } from "@/lib/utils";
import {
  AdField,
  AdFormData,
  AdStep,
  AdUploadError,
  BatchStatus,
  FunnelStage,
  getAdForm,
  getUploadSettings,
  setStripMetadata,
  getAdsets,
  getBatch,
  LaunchErrors,
  launchAds,
  Media,
  Placement,
  SettingField,
  uploadAdFile,
} from "@/lib/ad-uploads-api";

// Upload ads (2026-12-21, Jayden): what /kado-ad does in Slack, in the
// browser and without Slack's limits. Drop up to 12 videos or images at once;
// each becomes a card (side by side, not one long list) with its own ad name,
// copy and landing page. "Same copy for all" only fills the cards: each card
// keeps its own copy after that. Then the shared settings, and Kado uploads
// everything to Meta and makes the ads. The API checks it all with the Slack
// form's rules, so the two never disagree.

const VIDEO_EXT = ["mp4", "mov"];
const IMAGE_EXT = ["jpg", "jpeg", "png"];
const ACCEPT = ".mp4,.mov,.jpg,.jpeg,.png,video/mp4,video/quicktime,image/jpeg,image/png";
const PARALLEL_UPLOADS = 2;

const extOf = (name: string) => (name.split(".").pop() ?? "").toLowerCase();
const mediaOfName = (name: string): Media | null =>
  VIDEO_EXT.includes(extOf(name)) ? "video" : IMAGE_EXT.includes(extOf(name)) ? "image" : null;
const mediaOfLink = (url: string): Media | null => {
  try {
    return mediaOfName(new URL(url).pathname);
  } catch {
    return null;
  }
};
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)}MB`;

interface Copy {
  adName: string;
  primaryText: string;
  headline: string;
  description: string;
  landingUrl: string;
}

interface AdCard extends Copy {
  key: string;
  kind: "file" | "link";
  file: File | null;
  previewUrl: string | null;
  media: Media | null;
  url: string;
  upload: { state: "queued" | "uploading" | "done" | "error"; progress: number; uploadId: string | null; error: string | null };
}

interface Settings {
  cta: string;
  urlTags: string;
  placement: Placement;
  campaignId: string;
  adsetId: string;
  stage: FunnelStage;
  campaignName: string;
  adsetName: string;
  dailyBudget: string;
  cold: boolean;
  retargeting: boolean;
  excludePurchasers: boolean;
  rtAll: boolean;
  exAll: boolean;
  retargetIds: string[];
  excludeIds: string[];
  status: "ACTIVE" | "PAUSED";
}

const PLACEMENTS: { value: Placement; label: string }[] = [
  { value: "existing_adset", label: "Existing ad set" },
  { value: "new_adset", label: "New ad set" },
  { value: "new_campaign", label: "New campaign" },
];

const GROUP_LABEL: Record<string, string> = {
  website: "Website visitors",
  engagers: "Engagers",
  video: "Video viewers",
  customers: "Customers",
  other: "Other",
};

const STEP_LABEL: Record<AdStep, string> = {
  waiting: "Waiting its turn",
  uploading: "Uploading to Meta",
  processing: "Meta is processing the video",
  creative: "Making the creative",
  ready: "Creative made, waiting for the ad set",
  ad: "Making the ad",
  live: "Made in Meta",
  failed: "Failed",
};

/** The audience ticks each funnel stage starts with (same as the Slack form). */
function stageAudience(stage: FunnelStage) {
  return stage === "MOF"
    ? { cold: false, retargeting: true, excludePurchasers: true }
    : stage === "BOF"
      ? { cold: false, retargeting: true, excludePurchasers: false }
      : { cold: true, retargeting: false, excludePurchasers: false };
}

function initialSettings(form: AdFormData): Settings {
  return {
    cta: form.ctas[0]?.value ?? "SHOP_NOW",
    urlTags: form.defaults.urlTags,
    placement: "existing_adset",
    campaignId: "",
    adsetId: "",
    stage: "TOF",
    campaignName: form.defaults.stages.TOF.campaignName,
    adsetName: form.defaults.adsetName,
    dailyBudget: "",
    ...stageAudience("TOF"),
    rtAll: false,
    exAll: false,
    retargetIds: [],
    excludeIds: form.audiences.filter((a) => a.purchaser).map((a) => a.id),
    status: "PAUSED",
  };
}

const etTime = (iso: string) =>
  `${new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;

// ---------- small form pieces ----------

const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50";
const textareaClass =
  "w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20";

function Field({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <FieldLabel>{label}</FieldLabel>
      {children}
      {error ? <p className="text-xs text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Check({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: React.ReactNode; disabled?: boolean }) {
  return (
    <label className={cn("flex items-start gap-2 text-sm", disabled && "opacity-50")}>
      <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

function AudiencePicker({
  audiences,
  picked,
  onChange,
  disabled,
}: {
  audiences: AdFormData["audiences"];
  picked: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const [q, setQ] = useState("");
  const shown = audiences.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()));
  const groups = Object.keys(GROUP_LABEL)
    .map((g) => ({ g, list: shown.filter((a) => a.group === g) }))
    .filter((x) => x.list.length);
  return (
    <div className={cn("flex flex-col gap-2 rounded-md border border-border p-2", disabled && "pointer-events-none opacity-50")}>
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${audiences.length} audiences`} className="h-7" />
      <div className="max-h-48 overflow-y-auto pr-1">
        {groups.map(({ g, list }) => (
          <div key={g} className="mb-2">
            <p className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{GROUP_LABEL[g]}</p>
            {list.map((a) => (
              <Check
                key={a.id}
                checked={picked.includes(a.id)}
                onChange={(on) => onChange(on ? [...picked, a.id] : picked.filter((id) => id !== a.id))}
                label={<span className="text-xs">{a.name}</span>}
              />
            ))}
          </div>
        ))}
        {!groups.length && <p className="text-xs text-muted-foreground">No audience matches.</p>}
      </div>
      <p className="text-xs text-muted-foreground">{picked.length} picked</p>
    </div>
  );
}

// ---------- one ad ----------

function Preview({ card }: { card: AdCard }) {
  const src = card.previewUrl ?? (card.kind === "link" && card.url.startsWith("https://") ? card.url : null);
  const media = card.media ?? (card.kind === "link" ? mediaOfLink(card.url) : null);
  if (src && media === "video")
    return <video src={src} className="h-48 w-full rounded-md bg-black object-contain" muted controls preload="metadata" />;
  if (src && media === "image")
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={card.adName} className="h-48 w-full rounded-md bg-muted object-contain" />;
  return (
    <div className="flex h-48 w-full flex-col items-center justify-center gap-1 rounded-md bg-muted text-xs text-muted-foreground">
      <Link2 className="size-5" />
      Paste a link ending in .mp4, .mov, .jpg or .png
    </div>
  );
}

function AdCardView({
  card,
  index,
  errors,
  locked,
  progress,
  onChange,
  onRemove,
}: {
  card: AdCard;
  index: number;
  errors?: Partial<Record<AdField, string>>;
  locked: boolean;
  progress?: BatchStatus["ads"][number];
  onChange: (key: string, patch: Partial<AdCard>) => void;
  onRemove: (key: string) => void;
}) {
  const set = (f: keyof Copy | "url") => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(card.key, { [f]: e.target.value });
  const Icon = card.media === "image" ? ImageIcon : card.media === "video" ? Film : Link2;
  const up = card.upload;
  return (
    <Card className={cn("px-3 py-3", (errors && Object.keys(errors).length > 0) || progress?.step === "failed" ? "border-destructive/60" : "")}>
      <CardContent className="flex flex-col gap-3 px-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">
              Ad {index + 1}
              {card.file ? `: ${card.file.name}` : ""}
            </span>
          </div>
          {!locked && (
            <Button size="sm" variant="ghost" onClick={() => onRemove(card.key)} aria-label={`Remove ad ${index + 1}`}>
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>

        <Preview card={card} />

        {card.kind === "file" && card.file && (
          <div className="flex flex-col gap-1 text-xs">
            {up.state === "uploading" || up.state === "queued" ? (
              <>
                <div className="flex justify-between text-muted-foreground">
                  <span>{up.state === "queued" ? "Waiting to upload" : "Uploading to Kado"}</span>
                  <span>
                    {Math.round(up.progress * 100)}% of {mb(card.file.size)}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(up.progress * 100)}%` }} />
                </div>
              </>
            ) : up.state === "done" ? (
              <span className="flex items-center gap-1 text-status-good">
                <CheckCircle2 className="size-3.5" /> Uploaded ({mb(card.file.size)})
              </span>
            ) : (
              <span className="flex items-center gap-1 text-destructive">
                <CircleAlert className="size-3.5" /> {up.error}
              </span>
            )}
          </div>
        )}
        {errors?.file && <p className="text-xs text-destructive">{errors.file}</p>}

        {card.kind === "link" && (
          <Field label="Link to the video or image">
            <Input value={card.url} onChange={set("url")} disabled={locked} placeholder="https://..." aria-invalid={!!errors?.file} />
          </Field>
        )}
        <Field label="Ad name" error={errors?.adName}>
          <Input value={card.adName} onChange={set("adName")} disabled={locked} maxLength={200} aria-invalid={!!errors?.adName} />
        </Field>
        <Field label="Primary text" error={errors?.primaryText}>
          <textarea
            className={textareaClass}
            rows={4}
            value={card.primaryText}
            onChange={set("primaryText")}
            disabled={locked}
            maxLength={2000}
            aria-invalid={!!errors?.primaryText}
          />
        </Field>
        <Field label="Headline" error={errors?.headline}>
          <Input value={card.headline} onChange={set("headline")} disabled={locked} maxLength={255} aria-invalid={!!errors?.headline} />
        </Field>
        <Field label="Description (optional)" error={errors?.description}>
          <Input value={card.description} onChange={set("description")} disabled={locked} maxLength={255} />
        </Field>
        <Field label="Landing page" error={errors?.landingUrl}>
          <Input value={card.landingUrl} onChange={set("landingUrl")} disabled={locked} placeholder="https://..." aria-invalid={!!errors?.landingUrl} />
        </Field>

        {progress && (
          <div
            className={cn(
              "flex flex-col gap-1 rounded-md px-3 py-2 text-xs",
              progress.step === "failed" ? "bg-destructive/10 text-destructive" : progress.step === "live" ? "bg-status-good/10 text-status-good" : "bg-muted"
            )}
          >
            <span className="flex items-center gap-1.5 font-medium">
              {progress.step === "live" ? (
                <CheckCircle2 className="size-3.5" />
              ) : progress.step === "failed" ? (
                <CircleAlert className="size-3.5" />
              ) : (
                <Loader2 className="size-3.5 animate-spin" />
              )}
              {STEP_LABEL[progress.step]}
            </span>
            {progress.error && <span>{progress.error}</span>}
            {progress.hint && <span>What to do: {progress.hint}</span>}
            {progress.adsManagerUrl && (
              <a href={progress.adsManagerUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 underline">
                Open in Ads Manager <ExternalLink className="size-3" />
              </a>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------- the page ----------

export function UploadAdsClient({ clientId }: { clientId: string }) {
  const canEdit = useCanEdit(clientId);
  const formQ = useQuery({ queryKey: ["ad-upload-form", clientId], queryFn: () => getAdForm(clientId), enabled: canEdit === true, retry: false });
  const form = formQ.data;

  if (canEdit === undefined) return <Shell clientId={clientId}><Skeleton className="h-48 w-full" /></Shell>;
  if (!canEdit)
    return (
      <Shell clientId={clientId}>
        <p className="text-sm text-muted-foreground">
          Only media buyers, account leads, admins and the owner can upload ads for this client.
        </p>
      </Shell>
    );
  return (
    <Shell clientId={clientId}>
      {formQ.isLoading && <Skeleton className="h-48 w-full" />}
      {formQ.error && (
        <Card className="px-4 py-4">
          <CardContent className="flex flex-col gap-1 px-0 text-sm">
            <p className="text-destructive">{(formQ.error as Error).message}</p>
            {formQ.error instanceof AdUploadError && formQ.error.hint && <p className="text-muted-foreground">What to do: {formQ.error.hint}</p>}
          </CardContent>
        </Card>
      )}
      {form && <UploadForm clientId={clientId} form={form} />}
    </Shell>
  );
}

function Shell({ clientId, children }: { clientId: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <h1 className="text-lg font-semibold">Upload Ads</h1>
        <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
          Drop in videos or images, give each ad its copy, pick where they go, and Kado uploads them to Meta and makes the ads. The same as
          /kado-ad in Slack, without its limits.
        </p>
      </div>
      {children}
    </div>
  );
}

let seq = 0;
const newKey = () => `ad-${Date.now()}-${++seq}`;

function UploadForm({ clientId, form }: { clientId: string; form: AdFormData }) {
  const max = form.limits.maxAds;
  const [cards, setCards] = useState<AdCard[]>([]);
  const [s, setS] = useState<Settings>(() => initialSettings(form));
  const [shared, setShared] = useState<Copy>({ adName: "", primaryText: "", headline: "", description: "", landingUrl: form.defaults.landingUrl ?? "" });
  const [notice, setNotice] = useState<string | null>(null);
  const [errors, setErrors] = useState<LaunchErrors | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [launchedKeys, setLaunchedKeys] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const queryClient = useQueryClient();
  const settingsQ = useQuery({ queryKey: ["ad-upload-settings", clientId], queryFn: () => getUploadSettings(clientId), retry: false });
  const stripOn = settingsQ.data?.stripMetadata ?? true;
  const [savingStrip, setSavingStrip] = useState(false);
  const [stripError, setStripError] = useState<string | null>(null);
  const toggleStrip = async (on: boolean) => {
    setSavingStrip(true);
    setStripError(null);
    try {
      const res = await setStripMetadata(clientId, on);
      queryClient.setQueryData(["ad-upload-settings", clientId], res);
    } catch (e) {
      setStripError((e as Error).message);
    } finally {
      setSavingStrip(false);
    }
  };
  const counter = useRef(0);
  const aborts = useRef(new Map<string, () => void>());
  const started = useRef(new Set<string>());
  const inputRef = useRef<HTMLInputElement>(null);

  const patchCard = useCallback((key: string, patch: Partial<AdCard>) => {
    setCards((cs) => cs.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }, []);

  // Free the previews when the page goes away.
  const cardsRef = useRef(cards);
  useEffect(() => {
    cardsRef.current = cards;
  }, [cards]);
  useEffect(
    () => () => {
      for (const c of cardsRef.current) if (c.previewUrl) URL.revokeObjectURL(c.previewUrl);
      for (const abort of aborts.current.values()) abort();
    },
    []
  );

  // Upload queued files, a couple at a time.
  useEffect(() => {
    const running = cards.filter((c) => c.upload.state === "uploading").length;
    const next = cards.filter((c) => c.upload.state === "queued" && c.file && !started.current.has(c.key)).slice(0, Math.max(0, PARALLEL_UPLOADS - running));
    for (const c of next) {
      started.current.add(c.key);
      const key = c.key;
      const job = uploadAdFile(clientId, c.file!, (p) =>
        setCards((cs) => cs.map((x) => (x.key === key ? { ...x, upload: { ...x.upload, progress: p } } : x)))
      );
      aborts.current.set(key, job.abort);
      setCards((cs) => cs.map((x) => (x.key === key ? { ...x, upload: { ...x.upload, state: "uploading" } } : x)));
      job.done
        .then((u) => setCards((cs) => cs.map((x) => (x.key === key ? { ...x, media: u.media, upload: { state: "done", progress: 1, uploadId: u.uploadId, error: null } } : x))))
        .catch((e: Error) => setCards((cs) => cs.map((x) => (x.key === key ? { ...x, upload: { ...x.upload, state: "error", error: e.message } } : x))))
        .finally(() => aborts.current.delete(key));
    }
  }, [cards, clientId]);

  const nameFor = (media: Media | null) => {
    counter.current += 1;
    const base = media === "image" ? form.defaults.image : media === "video" ? form.defaults.video : form.defaults.video.replace(/^VID_/, "AD_");
    return `${base}_${counter.current}`;
  };

  const blankCopy = (media: Media | null): Copy => ({
    adName: nameFor(media),
    primaryText: "",
    headline: "",
    description: "",
    landingUrl: form.defaults.landingUrl ?? "",
  });

  const addFiles = (list: FileList | File[]) => {
    const files = Array.from(list);
    const room = max - cards.length;
    const skipped: string[] = [];
    const added: AdCard[] = [];
    for (const f of files) {
      const media = mediaOfName(f.name);
      if (!media) {
        skipped.push(`${f.name} (not an MP4, MOV, JPG or PNG)`);
        continue;
      }
      const limit = media === "image" ? form.limits.imageBytes : form.limits.videoBytes;
      if (f.size > limit) {
        skipped.push(`${f.name} (over ${mb(limit)})`);
        continue;
      }
      if (added.length >= room) {
        skipped.push(`${f.name} (${max} ads at most)`);
        continue;
      }
      added.push({
        key: newKey(),
        kind: "file",
        file: f,
        previewUrl: URL.createObjectURL(f),
        media,
        url: "",
        ...blankCopy(media),
        upload: { state: "queued", progress: 0, uploadId: null, error: null },
      });
    }
    if (added.length) setCards((cs) => [...cs, ...added]);
    setNotice(skipped.length ? `Not added: ${skipped.join("; ")}.` : null);
  };

  const addLink = () => {
    if (cards.length >= max) return;
    setCards((cs) => [
      ...cs,
      { key: newKey(), kind: "link", file: null, previewUrl: null, media: null, url: "", ...blankCopy(null), upload: { state: "done", progress: 1, uploadId: null, error: null } },
    ]);
  };

  const remove = (key: string) => {
    aborts.current.get(key)?.();
    setCards((cs) => {
      const c = cs.find((x) => x.key === key);
      if (c?.previewUrl) URL.revokeObjectURL(c.previewUrl);
      return cs.filter((x) => x.key !== key);
    });
  };

  // "Same copy for all": copies the filled-in fields into every card, once.
  // Each card then keeps its own values, so editing one never changes another.
  const fillAll = () => {
    const fill: Partial<Copy> = {};
    for (const f of ["primaryText", "headline", "description", "landingUrl"] as const) if (shared[f].trim()) fill[f] = shared[f];
    setCards((cs) => cs.map((c) => ({ ...c, ...fill })));
  };

  const campaign = form.campaigns.find((c) => c.id === s.campaignId);
  const adsetsQ = useQuery({
    queryKey: ["ad-upload-adsets", clientId, s.campaignId],
    queryFn: () => getAdsets(clientId, s.campaignId),
    enabled: s.placement === "existing_adset" && !!s.campaignId,
  });
  const purchasers = form.audiences.filter((a) => a.purchaser);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((x) => ({ ...x, [k]: v }));
  const setStage = (stage: FunnelStage) =>
    setS((x) => ({ ...x, stage, ...form.defaults.stages[stage], ...stageAudience(stage) }));
  const setPlacement = (placement: Placement) =>
    setS((x) => ({
      ...x,
      placement,
      ...(placement === "new_campaign"
        ? { ...form.defaults.stages[x.stage], ...stageAudience(x.stage) }
        : placement === "new_adset"
          ? { adsetName: form.defaults.adsetName, ...stageAudience("TOF") }
          : {}),
    }));

  const batchQ = useQuery({
    queryKey: ["ad-upload-batch", clientId, batchId],
    queryFn: () => getBatch(clientId, batchId!),
    enabled: !!batchId,
    refetchInterval: (q) => (q.state.data?.done ? false : 3000),
  });
  const batch = batchQ.data;
  const locked = !!batchId || launching;

  const uploading = cards.some((c) => c.upload.state === "queued" || c.upload.state === "uploading");
  const brokenUploads = cards.filter((c) => c.upload.state === "error").length;

  const launch = async () => {
    setErrors(null);
    setFormError(null);
    setLaunching(true);
    try {
      const res = await launchAds(clientId, {
        ads: cards.map((c) => ({
          uploadId: c.kind === "file" ? c.upload.uploadId : null,
          url: c.kind === "link" ? c.url.trim() : null,
          adName: c.adName,
          primaryText: c.primaryText,
          headline: c.headline,
          description: c.description,
          landingUrl: c.landingUrl,
        })),
        cta: s.cta,
        urlTags: s.urlTags,
        placement: s.placement,
        campaignId: s.placement === "new_campaign" ? null : s.campaignId || null,
        adsetId: s.placement === "existing_adset" ? s.adsetId || null : null,
        stage: s.stage,
        campaignName: s.campaignName,
        adsetName: s.adsetName,
        dailyBudget: s.dailyBudget,
        cold: s.cold,
        retargeting: s.retargeting,
        excludePurchasers: s.excludePurchasers,
        rtAll: s.rtAll,
        exAll: s.exAll,
        retargetIds: s.retargetIds,
        excludeIds: s.excludeIds,
        status: s.status,
      });
      setLaunchedKeys(cards.map((c) => c.key));
      setBatchId(res.batchId);
    } catch (e) {
      if (e instanceof AdUploadError && e.fields) {
        setErrors(e.fields);
        setFormError(e.fields.settings.form ?? e.message);
      } else setFormError((e as Error).message);
    } finally {
      setLaunching(false);
    }
  };

  const progressFor = (key: string) => {
    const i = launchedKeys.indexOf(key);
    return i >= 0 ? batch?.ads[i] : undefined;
  };

  const startOver = () => {
    for (const c of cards) if (c.previewUrl) URL.revokeObjectURL(c.previewUrl);
    setCards([]);
    setBatchId(null);
    setLaunchedKeys([]);
    setErrors(null);
    setFormError(null);
    counter.current = 0;
  };

  // Keep only the ads that failed (their files are still on Kado) and try again.
  const retryFailed = () => {
    if (!batch) return;
    const failed = new Set(launchedKeys.filter((_, i) => batch.ads[i]?.step === "failed"));
    setCards((cs) => {
      for (const c of cs) if (!failed.has(c.key) && c.previewUrl) URL.revokeObjectURL(c.previewUrl);
      return cs.filter((c) => failed.has(c.key));
    });
    setBatchId(null);
    setLaunchedKeys([]);
  };

  const err = (f: SettingField) => errors?.settings[f];
  const liveCount = batch?.ads.filter((a) => a.step === "live").length ?? 0;
  const failedCount = batch?.ads.filter((a) => a.step === "failed").length ?? 0;

  return (
    <div className="flex flex-col gap-6">
      {/* Drop zone */}
      {!locked && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
          }}
          className={cn(
            "flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors",
            dragging ? "border-primary bg-primary/5" : "border-border bg-muted/20"
          )}
        >
          <Upload className="size-6 text-muted-foreground" />
          <p className="text-sm font-medium">Drag videos and images here, as many as you like at once</p>
          <p className="text-xs text-muted-foreground">
            MP4 or MOV up to {mb(form.limits.videoBytes)}, JPG or PNG up to {mb(form.limits.imageBytes)}. Up to {max} ads ({cards.length} so far).
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={() => inputRef.current?.click()} disabled={cards.length >= max}>
              Choose files
            </Button>
            <Button size="sm" variant="outline" onClick={addLink} disabled={cards.length >= max}>
              <Link2 className="size-4" /> Add one from a link
            </Button>
          </div>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPT}
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          {notice && <p className="text-xs text-status-warning">{notice}</p>}
        </div>
      )}

      {/* Remove metadata (saved for this client, on by default) */}
      {!locked && (
        <div className="flex flex-col gap-1">
          <Check
            checked={stripOn}
            disabled={savingStrip || settingsQ.isLoading}
            onChange={toggleStrip}
            label={
              <>
                <span className="font-medium">Remove metadata from every ad file</span>
                <span className="block text-xs text-muted-foreground">
                  Camera and phone details, GPS location, dates, editing software and author are removed as each file uploads. The image or video itself is not changed. Saved for this client, and used by /kado-ad in Slack and for links too.
                </span>
              </>
            }
          />
          {stripError && <p className="text-xs text-destructive">{stripError}</p>}
        </div>
      )}

      {/* Same copy for all */}
      {cards.length > 1 && !locked && (
        <SettingsCard
          icon={Wand2}
          title="Same copy for all"
          description="Fills every card with what you type here. Each card keeps its own copy after that, so you can still change any one ad on its own."
          footer={
            <Button size="sm" variant="outline" onClick={fillAll}>
              Fill {cards.length} cards
            </Button>
          }
        >
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field label="Primary text">
              <textarea className={textareaClass} rows={3} value={shared.primaryText} onChange={(e) => setShared((x) => ({ ...x, primaryText: e.target.value }))} />
            </Field>
            <div className="flex flex-col gap-3">
              <Field label="Headline">
                <Input value={shared.headline} onChange={(e) => setShared((x) => ({ ...x, headline: e.target.value }))} />
              </Field>
              <Field label="Description">
                <Input value={shared.description} onChange={(e) => setShared((x) => ({ ...x, description: e.target.value }))} />
              </Field>
            </div>
            <Field label="Landing page" hint="Empty fields here leave the cards as they are.">
              <Input value={shared.landingUrl} onChange={(e) => setShared((x) => ({ ...x, landingUrl: e.target.value }))} placeholder="https://..." />
            </Field>
          </div>
        </SettingsCard>
      )}

      {/* The ads, side by side */}
      {cards.length > 0 && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {cards.map((c, i) => (
            <AdCardView
              key={c.key}
              card={c}
              index={i}
              errors={errors?.ads[i]}
              locked={locked}
              progress={progressFor(c.key)}
              onChange={patchCard}
              onRemove={remove}
            />
          ))}
        </div>
      )}

      {/* Shared settings */}
      {cards.length > 0 && (
        <SettingsCard
          title="Where they go"
          description={`One button, URL tags and ad set for all ${cards.length} ${cards.length === 1 ? "ad" : "ads"}.`}
        >
          <fieldset disabled={locked} className="flex flex-col gap-5">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Button" error={err("cta")}>
                <select className={selectClass} value={s.cta} onChange={(e) => set("cta", e.target.value)}>
                  {form.ctas.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="URL tags" error={err("urlTags")} hint="Kado's standard tags, so purchases are credited to each ad.">
                <Input value={s.urlTags} onChange={(e) => set("urlTags", e.target.value)} className="font-mono text-xs" aria-invalid={!!err("urlTags")} />
              </Field>
            </div>

            <div className="flex flex-col gap-2">
              <FieldLabel>Put them in</FieldLabel>
              <SegmentedToggle value={s.placement} onChange={setPlacement} options={PLACEMENTS} />
            </div>

            {s.placement === "new_campaign" ? (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field label="Funnel stage">
                  <select className={selectClass} value={s.stage} onChange={(e) => setStage(e.target.value as FunnelStage)}>
                    {form.stages.map((x) => (
                      <option key={x.value} value={x.value}>
                        {x.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="New campaign name" error={err("campaignName")} hint="Made like Kado's test campaigns: Sales (or Leads), the budget on the ad set.">
                  <Input value={s.campaignName} onChange={(e) => set("campaignName", e.target.value)} aria-invalid={!!err("campaignName")} />
                </Field>
              </div>
            ) : !form.campaigns.length ? (
              <p className="text-sm text-status-warning">This ad account has no active or paused campaigns. Pick New campaign instead.</p>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field label="Campaign" error={err("campaignId")}>
                  <select
                    className={selectClass}
                    value={s.campaignId}
                    onChange={(e) => setS((x) => ({ ...x, campaignId: e.target.value, adsetId: "" }))}
                  >
                    <option value="">Pick a campaign</option>
                    {form.campaigns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                        {c.status === "PAUSED" || c.cbo ? ` (${[c.status === "PAUSED" ? "paused" : "", c.cbo ? "CBO" : ""].filter(Boolean).join(", ")})` : ""}
                      </option>
                    ))}
                  </select>
                </Field>
                {s.placement === "existing_adset" ? (
                  <Field label="Ad set" error={err("adsetId")}>
                    {!s.campaignId ? (
                      <p className="text-xs text-muted-foreground">Pick a campaign to see its ad sets.</p>
                    ) : adsetsQ.isLoading ? (
                      <Skeleton className="h-9 w-full" />
                    ) : adsetsQ.error ? (
                      <p className="text-xs text-destructive">{(adsetsQ.error as Error).message}</p>
                    ) : !adsetsQ.data?.length ? (
                      <p className="text-xs text-status-warning">That campaign has no active or paused ad sets. Pick New ad set instead.</p>
                    ) : (
                      <select className={selectClass} value={s.adsetId} onChange={(e) => set("adsetId", e.target.value)}>
                        <option value="">Pick an ad set</option>
                        {adsetsQ.data.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                            {a.status === "PAUSED" ? " (paused)" : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                ) : null}
              </div>
            )}

            {s.placement !== "existing_adset" && (
              <>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <Field label="New ad set name" error={err("adsetName")}>
                    <Input value={s.adsetName} onChange={(e) => set("adsetName", e.target.value)} aria-invalid={!!err("adsetName")} />
                  </Field>
                  {s.placement === "new_adset" && campaign?.cbo ? (
                    <p className="self-end text-xs text-muted-foreground">This campaign uses a campaign budget (CBO), so the budget is set at the campaign level.</p>
                  ) : (
                    <Field label="Daily budget ($)" error={err("dailyBudget")}>
                      <Input inputMode="decimal" value={s.dailyBudget} onChange={(e) => set("dailyBudget", e.target.value)} placeholder="50" aria-invalid={!!err("dailyBudget")} />
                    </Field>
                  )}
                </div>

                <div className="flex flex-col gap-3">
                  <FieldLabel>Audience</FieldLabel>
                  <div className="flex flex-wrap gap-x-6 gap-y-2">
                    <Check checked={s.cold} onChange={(v) => set("cold", v)} label="Cold (broad, Advantage+ audience)" />
                    <Check checked={s.retargeting} onChange={(v) => set("retargeting", v)} label="Retargeting" disabled={!form.audiences.length} />
                    <Check checked={s.excludePurchasers} onChange={(v) => set("excludePurchasers", v)} label="Exclude purchasers" disabled={!form.audiences.length} />
                  </div>
                  {err("audience") && <p className="text-xs text-destructive">{err("audience")}</p>}
                  {!form.audiences.length && (
                    <p className="text-xs text-muted-foreground">No custom audiences in this ad account, so Retargeting and Exclude purchasers are not available.</p>
                  )}
                  {s.cold && s.retargeting && (
                    <p className="text-xs text-muted-foreground">With Cold ticked too, the retargeting audiences become suggestions for Advantage+.</p>
                  )}
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {s.retargeting && form.audiences.length > 0 && (
                      <div className="flex flex-col gap-2">
                        <Check
                          checked={s.rtAll}
                          onChange={(v) => set("rtAll", v)}
                          label={`Use all retargeting audiences (${form.audiences.length})`}
                        />
                        {err("rtAll") && <p className="text-xs text-destructive">{err("rtAll")}</p>}
                        <AudiencePicker audiences={form.audiences} picked={s.retargetIds} onChange={(ids) => set("retargetIds", ids)} disabled={s.rtAll} />
                        {err("retargetIds") && <p className="text-xs text-destructive">{err("retargetIds")}</p>}
                      </div>
                    )}
                    {s.excludePurchasers && form.audiences.length > 0 && (
                      <div className="flex flex-col gap-2">
                        {purchasers.length > 0 && (
                          <Check checked={s.exAll} onChange={(v) => set("exAll", v)} label={`Exclude all purchaser audiences (${purchasers.length})`} />
                        )}
                        {err("exAll") && <p className="text-xs text-destructive">{err("exAll")}</p>}
                        <AudiencePicker audiences={form.audiences} picked={s.excludeIds} onChange={(ids) => set("excludeIds", ids)} disabled={s.exAll} />
                        {err("excludeIds") && <p className="text-xs text-destructive">{err("excludeIds")}</p>}
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}

            <div className="flex flex-col gap-2">
              <FieldLabel>Status</FieldLabel>
              <SegmentedToggle
                value={s.status}
                onChange={(v) => set("status", v)}
                options={[
                  { value: "PAUSED", label: "Create paused" },
                  { value: "ACTIVE", label: "Launch now" },
                ]}
              />
              <p className="text-xs text-muted-foreground">
                {s.status === "PAUSED" ? "Turn them on in Ads Manager when ready." : "The ads go live as soon as Meta approves them."}
              </p>
            </div>
          </fieldset>
        </SettingsCard>
      )}

      {/* Launch, and the result */}
      {cards.length > 0 && !batchId && (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {formError && <p className="text-sm text-destructive">{formError}</p>}
          {uploading && <p className="text-xs text-muted-foreground">Waiting for the files to finish uploading...</p>}
          {brokenUploads > 0 && <p className="text-xs text-destructive">Remove the {brokenUploads === 1 ? "file that" : "files that"} failed to upload, or add them again.</p>}
          <Button onClick={launch} disabled={launching || uploading || brokenUploads > 0 || cards.length > max}>
            {launching ? "Starting..." : `Make the ${cards.length === 1 ? "ad" : `${cards.length} ads`}`}
          </Button>
        </div>
      )}

      {batchId && (
        <Card className="px-4 py-4">
          <CardContent className="flex flex-col gap-3 px-0 text-sm">
            {!batch ? (
              <p className="flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" /> Starting...
              </p>
            ) : !batch.done ? (
              <p className="flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" /> Uploading {batch.ads.length} {batch.ads.length === 1 ? "ad" : "ads"} to Meta (started {etTime(batch.createdAt)}). Videos can
                take a few minutes each. You can leave this page; Kado keeps going.
              </p>
            ) : (
              <>
                <p className="flex items-center gap-2 font-medium">
                  {failedCount === 0 ? <CheckCircle2 className="size-4 text-status-good" /> : <CircleAlert className="size-4 text-destructive" />}
                  {failedCount === 0
                    ? `${liveCount} ${liveCount === 1 ? "ad" : "ads"} made in Meta`
                    : liveCount
                      ? `${liveCount} of ${batch.ads.length} ads made in Meta`
                      : `Couldn't make the ${batch.ads.length === 1 ? "ad" : `${batch.ads.length} ads`}`}
                  <Badge variant="outline">{batch.requestedStatus === "ACTIVE" ? "Live now" : "Paused"}</Badge>
                </p>
                <p className="text-xs text-muted-foreground">
                  Started {etTime(batch.createdAt)}.{" "}
                  {batch.postedToTeamChannel === true
                    ? "The result is also posted in the client's #gcg- team channel."
                    : batch.postedToTeamChannel === false
                      ? "Kado couldn't post the result in the #gcg- team channel."
                      : form.teamChannel
                        ? ""
                        : "This client has no #gcg- team channel, so the result is only here."}
                </p>
                <ul className="flex flex-col gap-1 text-xs">
                  {batch.ads.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2">
                      {a.step === "live" ? <CheckCircle2 className="size-3.5 text-status-good" /> : <CircleAlert className="size-3.5 text-destructive" />}
                      <span className="font-mono">{a.adName}</span>
                      {a.landingUrl && <span className="text-muted-foreground">to {a.landingUrl}</span>}
                      {a.adsManagerUrl ? (
                        <a href={a.adsManagerUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 underline">
                          Open in Ads Manager <ExternalLink className="size-3" />
                        </a>
                      ) : (
                        a.error && <span className="text-destructive">{a.error}</span>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap gap-2">
                  {failedCount > 0 && (
                    <Button size="sm" onClick={retryFailed}>
                      Fix and try the failed {failedCount === 1 ? "ad" : "ads"} again
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={startOver}>
                    Upload more ads
                  </Button>
                  {batch.campaignUrl && (
                    <a href={batch.campaignUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 self-center text-xs underline">
                      Ads Manager <ExternalLink className="size-3" />
                    </a>
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

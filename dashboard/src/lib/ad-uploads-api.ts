import { getToken, redirectToLogin } from "./auth";

// Upload ads tab (2026-12-21): /kado-ad in the browser. Kept in its own file
// like costs-api.ts. Files go up one at a time with XMLHttpRequest so the
// page can show each file's upload progress (fetch can't report it).

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

/** An API error, with the per-field errors of a launch when there are some. */
export class AdUploadError extends Error {
  constructor(message: string, public hint?: string, public fields?: LaunchErrors) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init?.body) headers.set("Content-Type", "application/json");
  const res = await fetch(`${API_URL}${path}`, { ...init, headers });
  if (res.status === 401) redirectToLogin();
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; hint?: string; errors?: LaunchErrors } | null;
    throw new AdUploadError(body?.error ?? `Request failed (${res.status})`, body?.hint, body?.errors);
  }
  return res.json() as Promise<T>;
}

export type FunnelStage = "TOF" | "MOF" | "BOF";
export type Placement = "existing_adset" | "new_adset" | "new_campaign";
export type Media = "video" | "image";

export interface AdFormData {
  campaigns: { id: string; name: string; status: string; cbo: boolean }[];
  audiences: { id: string; name: string; group: string; purchaser: boolean }[];
  defaults: {
    video: string;
    image: string;
    landingUrl: string | null;
    urlTags: string;
    adsetName: string;
    stages: Record<FunnelStage, { campaignName: string; adsetName: string }>;
  };
  ctas: { value: string; label: string }[];
  stages: { value: FunnelStage; label: string }[];
  limits: { maxAds: number; videoBytes: number; imageBytes: number };
  standardUrlTags: string;
  teamChannel: boolean;
}

export interface AdsetOption {
  id: string;
  name: string;
  status: string;
}

export interface UploadedFile {
  uploadId: string;
  media: Media;
  filename: string;
  size: number;
}

export interface LaunchAd {
  uploadId?: string | null;
  url?: string | null;
  adName: string;
  primaryText: string;
  headline: string;
  description: string;
  landingUrl: string;
}

export interface LaunchBody {
  ads: LaunchAd[];
  cta: string;
  urlTags: string;
  placement: Placement;
  campaignId: string | null;
  adsetId: string | null;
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

export type AdField = "file" | "adName" | "primaryText" | "headline" | "description" | "landingUrl";
export type SettingField =
  | "cta"
  | "urlTags"
  | "placement"
  | "campaignId"
  | "adsetId"
  | "campaignName"
  | "adsetName"
  | "dailyBudget"
  | "audience"
  | "rtAll"
  | "exAll"
  | "retargetIds"
  | "excludeIds"
  | "form";
export interface LaunchErrors {
  ads: Record<number, Partial<Record<AdField, string>>>;
  settings: Partial<Record<SettingField, string>>;
}

export type AdStep = "waiting" | "uploading" | "processing" | "creative" | "ready" | "ad" | "live" | "failed";

export interface BatchStatus {
  batchId: string;
  createdAt: string;
  done: boolean;
  placement: string;
  requestedStatus: string;
  campaignId: string | null;
  adsetId: string | null;
  campaignUrl: string | null;
  postedToTeamChannel: boolean | null;
  ads: {
    id: string;
    adName: string;
    landingUrl: string | null;
    step: AdStep;
    status: "building" | "live" | "failed";
    error: string | null;
    hint: string | null;
    metaAdId: string | null;
    adsManagerUrl: string | null;
  }[];
}

const base = (clientId: string) => `/clients/${clientId}/ad-uploads`;

export const getAdForm = (clientId: string) => request<AdFormData>(`${base(clientId)}/form`);

export const getAdsets = (clientId: string, campaignId: string) =>
  request<{ adsets: AdsetOption[] }>(`${base(clientId)}/adsets?campaignId=${encodeURIComponent(campaignId)}`).then((r) => r.adsets);

export const launchAds = (clientId: string, body: LaunchBody) =>
  request<{ batchId: string }>(`${base(clientId)}/launch`, { method: "POST", body: JSON.stringify(body) });

/** "Remove metadata from uploads": on unless turned off for this client (2026-12-21). */
export const getUploadSettings = (clientId: string) => request<{ stripMetadata: boolean }>(`${base(clientId)}/settings`);

export const setStripMetadata = (clientId: string, stripMetadata: boolean) =>
  request<{ stripMetadata: boolean }>(`${base(clientId)}/settings`, { method: "PUT", body: JSON.stringify({ stripMetadata }) });

export const getBatch = (clientId: string, batchId: string) => request<BatchStatus>(`${base(clientId)}/batches/${batchId}`);

/** Upload one file, reporting progress from 0 to 1. abort() cancels it. */
export function uploadAdFile(
  clientId: string,
  file: File,
  onProgress: (fraction: number) => void
): { done: Promise<UploadedFile>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<UploadedFile>((resolve, reject) => {
    xhr.open("POST", `${API_URL}${base(clientId)}/files`);
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status === 401) redirectToLogin();
      let body: { error?: string } & Partial<UploadedFile> = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // not JSON (a proxy error page)
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.uploadId) resolve(body as UploadedFile);
      else
        reject(
          new AdUploadError(
            body.error ?? (xhr.status === 413 ? "That file is too big." : `Upload failed (${xhr.status || "network"}).`)
          )
        );
    };
    xhr.onerror = () => reject(new AdUploadError("Upload failed: the connection dropped. Try again."));
    xhr.onabort = () => reject(new AdUploadError("Upload cancelled."));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
  return { done, abort: () => xhr.abort() };
}

"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getMe, updateMe, updatePassword, deleteAccount, getJobStatus, resendVerificationEmail, getAccountAuditLog, startMfaSetup, confirmMfaSetup, disableMfa } from "@/lib/api";
import { clearToken } from "@/lib/auth";
import { AuditLogSection } from "@/components/audit-log-section";
import { LogoUploadField } from "@/components/logo-upload-field";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { FieldLabel } from "@/components/ui/field-label";
import { Skeleton } from "@/components/ui/skeleton";

const JOB_LABEL: Record<string, string> = {
  ad_cost_sync: "Ad cost sync",
  ltv_refresh: "LTV refresh",
  audience_sync: "Audience sync",
  anomaly_detection: "Anomaly detection alerts",
  call_transcription: "Call transcription & AI scoring",
  webhook_retry: "Outbound webhook retries",
  warehouse_export: "BigQuery warehouse export",
  klaviyo_sync: "Klaviyo campaign sync",
  creative_fatigue: "Creative fatigue detection",
  budget_reallocation: "Budget recommendations",
  pause_candidates: "Pause candidate detection",
  recommendation_outcomes: "Recommendation outcome scoring",
  slack_updates: "Slack 8 AM ET updates + alerts (weekly update, pace, goal, records, winning ads, spend, reminders)",
  cost_per_purchase_refresh: "Cost-per-purchase refresh",
  tracking_health: "Tracking health checks",
};

function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

// Step 55 — TOTP-based 2FA. Three states: off (show "Enable"), setup-in-progress
// (QR code + confirm-code input shown), and on (show backup codes once right
// after confirming, then just "Disable"). Disabling requires the current
// password, same "prove you're still you" bar as changing it.
function MfaSection({ enabled, onChanged }: { enabled: boolean; onChanged: () => void }) {
  const [setupData, setSetupData] = useState<{ secret: string; qrCodeDataUrl: string } | null>(null);
  const [confirmCode, setConfirmCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [disablePassword, setDisablePassword] = useState("");

  const setup = useMutation({
    mutationFn: startMfaSetup,
    onSuccess: (data) => setSetupData(data),
  });
  const confirm = useMutation({
    mutationFn: () => confirmMfaSetup(confirmCode.trim()),
    onSuccess: (data) => {
      setBackupCodes(data.backupCodes);
      setSetupData(null);
      setConfirmCode("");
      onChanged();
    },
  });
  const disable = useMutation({
    mutationFn: () => disableMfa(disablePassword),
    onSuccess: () => {
      setDisablePassword("");
      onChanged();
    },
  });

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle className="flex items-center gap-2">
          Two-Factor Authentication
          <Badge variant={enabled ? "secondary" : "outline"} className="text-[10px]">
            {enabled ? "Enabled" : "Disabled"}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        {backupCodes && (
          <div className="flex flex-col gap-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3">
            <p className="text-sm font-medium">Save these backup codes now. They won&apos;t be shown again.</p>
            <p className="text-xs text-muted-foreground">Each one can be used once if you lose access to your authenticator app.</p>
            <div className="grid grid-cols-2 gap-1 font-mono text-sm">
              {backupCodes.map((c) => (
                <span key={c}>{c}</span>
              ))}
            </div>
            <Button size="sm" variant="outline" onClick={() => setBackupCodes(null)}>
              I&apos;ve saved these
            </Button>
          </div>
        )}

        {!enabled && !setupData && !backupCodes && (
          <div>
            <p className="mb-2 text-xs text-muted-foreground">
              Adds a second step to logging in: a 6-digit code from an authenticator app (Google Authenticator, Authy, etc).
            </p>
            <Button size="sm" disabled={setup.isPending} onClick={() => setup.mutate()}>
              {setup.isPending ? "Generating…" : "Enable 2FA"}
            </Button>
          </div>
        )}

        {setupData && (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={setupData.qrCodeDataUrl} alt="2FA setup QR code" className="h-40 w-40" />
            <p className="text-xs text-muted-foreground">Can&apos;t scan? Enter this manually: <span className="font-mono">{setupData.secret}</span></p>
            <div className="flex items-end gap-2">
              <div className="flex flex-col gap-1">
                <FieldLabel>6-digit code</FieldLabel>
                <Input className="w-32" value={confirmCode} onChange={(e) => setConfirmCode(e.target.value)} />
              </div>
              <Button size="sm" disabled={confirm.isPending || confirmCode.trim().length !== 6} onClick={() => confirm.mutate()}>
                Confirm
              </Button>
            </div>
            {confirm.isError && <p className="text-xs text-status-critical">{(confirm.error as Error).message}</p>}
          </div>
        )}

        {enabled && !backupCodes && (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">Disabling requires your current password.</p>
            <div className="flex items-end gap-2">
              <Input className="w-48" type="password" placeholder="Current password" value={disablePassword} onChange={(e) => setDisablePassword(e.target.value)} />
              <Button size="sm" variant="outline" disabled={disable.isPending || !disablePassword} onClick={() => disable.mutate()}>
                Disable 2FA
              </Button>
            </div>
            {disable.isError && <p className="text-xs text-status-critical">{(disable.error as Error).message}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SystemStatusSection() {
  const { data: runs, isLoading } = useQuery({ queryKey: ["job-status"], queryFn: getJobStatus });

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>System Status</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-0">
        <p className="text-xs text-muted-foreground">
          Background jobs run automatically while the API server is up. This is when each last ran, across every
          client, not just yours.
        </p>
        {isLoading && <Skeleton className="h-16 w-full" />}
        {!isLoading && runs?.length === 0 && (
          <p className="text-xs text-muted-foreground">No jobs have run yet.</p>
        )}
        {runs && runs.length > 0 && (
          <div className="flex flex-col gap-2">
            {runs.map((run) => (
              <div key={run.job_name} className="flex flex-col gap-1 rounded-lg border border-border px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{JOB_LABEL[run.job_name] ?? run.job_name}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">{formatDateTime(run.finished_at)}</span>
                    <Badge
                      variant={run.status === "success" ? "secondary" : "destructive"}
                      className="text-[10px]"
                    >
                      {run.status}
                    </Badge>
                  </div>
                </div>
                {run.error && <p className="text-xs text-status-critical">{run.error}</p>}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ProfileSection({
  agencyName,
  agencyLogoUrl,
  email,
  emailVerified,
  firstName: initialFirst,
  lastName: initialLast,
  username: initialUsername,
}: {
  agencyName: string;
  agencyLogoUrl: string | null;
  email: string;
  emailVerified: boolean;
  firstName: string;
  lastName: string;
  username: string;
}) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState(initialUsername);
  const [firstName, setFirstName] = useState(initialFirst);
  const [lastName, setLastName] = useState(initialLast);
  const [name, setName] = useState(agencyName);
  const [newEmail, setNewEmail] = useState(email);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["me"] });

  const nameMutation = useMutation({
    mutationFn: () => updateMe({ agency_name: name.trim() }),
    onSuccess: invalidate,
  });
  const personMutation = useMutation({
    mutationFn: () => updateMe({ first_name: firstName.trim(), last_name: lastName.trim() }),
    onSuccess: invalidate,
  });
  const personChanged = firstName.trim() !== initialFirst || lastName.trim() !== initialLast;
  const logoMutation = useMutation({
    mutationFn: (url: string | null) => updateMe({ agency_logo_url: url }),
    onSuccess: invalidate,
  });
  const emailMutation = useMutation({
    mutationFn: () => updateMe({ email: newEmail.trim() }),
    onSuccess: invalidate,
  });
  const resendMutation = useMutation({ mutationFn: resendVerificationEmail });
  const usernameMutation = useMutation({
    mutationFn: () => updateMe({ username: username.trim() }),
    onSuccess: invalidate,
  });

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Profile</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>First name</FieldLabel>
            <Input className="w-40" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Last name</FieldLabel>
            <Input className="w-40" value={lastName} onChange={(e) => setLastName(e.target.value)} />
          </div>
          <Button
            size="sm"
            disabled={!firstName.trim() || !lastName.trim() || !personChanged || personMutation.isPending}
            onClick={() => personMutation.mutate()}
          >
            Save
          </Button>
        </div>
        <p className="-mt-2 text-xs text-muted-foreground">Shown in the activity log and on the Team page instead of your email.</p>
        {personMutation.isError && <p className="text-xs text-status-critical">{(personMutation.error as Error).message}</p>}

        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Agency name</FieldLabel>
            <Input className="w-64" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <Button size="sm" disabled={!name.trim() || name.trim() === agencyName || nameMutation.isPending} onClick={() => nameMutation.mutate()}>
            Save
          </Button>
        </div>
        {nameMutation.isError && <p className="text-xs text-status-critical">{(nameMutation.error as Error).message}</p>}

        <LogoUploadField
          label="Agency logo"
          value={agencyLogoUrl}
          onChange={(url) => logoMutation.mutate(url)}
        />
        {logoMutation.isError && <p className="text-xs text-status-critical">{(logoMutation.error as Error).message}</p>}
        <p className="text-xs text-muted-foreground">
          Shown in the sidebar and anywhere else your agency&apos;s own branding appears, in place of the default Kado mark.
        </p>

        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Email</FieldLabel>
            <Input className="w-64" type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
          </div>
          <Button size="sm" disabled={!newEmail.trim() || newEmail.trim() === email || emailMutation.isPending} onClick={() => emailMutation.mutate()}>
            Save
          </Button>
          <Badge variant={emailVerified ? "secondary" : "outline"} className="text-[10px]">
            {emailVerified ? "verified" : "not verified"}
          </Badge>
        </div>
        {emailMutation.isError && <p className="text-xs text-status-critical">{(emailMutation.error as Error).message}</p>}

        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <FieldLabel>Username</FieldLabel>
            <Input
              className="w-64"
              value={username}
              autoCapitalize="none"
              spellCheck={false}
              placeholder="e.g. jayden"
              onChange={(e) => setUsername(e.target.value.toLowerCase())}
            />
          </div>
          <Button
            size="sm"
            disabled={username.trim() === initialUsername || usernameMutation.isPending}
            onClick={() => usernameMutation.mutate()}
          >
            Save
          </Button>
          {usernameMutation.isSuccess && <span className="text-xs text-status-good">Saved.</span>}
        </div>
        <p className="-mt-2 text-xs text-muted-foreground">
          Log in with this or your email. 3-30 characters: letters, numbers, dots, dashes or underscores. Leave blank to remove it.
        </p>
        {usernameMutation.isError && <p className="text-xs text-status-critical">{(usernameMutation.error as Error).message}</p>}
        {!emailVerified && (
          <div className="flex items-center gap-2">
            <Button size="xs" variant="outline" disabled={resendMutation.isPending} onClick={() => resendMutation.mutate()}>
              {resendMutation.isPending ? "Sending…" : "Resend verification email"}
            </Button>
            {resendMutation.isSuccess && <span className="text-xs text-status-good">Sent.</span>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PasswordSection() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const mutation = useMutation({
    mutationFn: () => updatePassword({ current_password: currentPassword, new_password: newPassword }),
    onSuccess: () => {
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    },
  });

  const mismatch = newPassword.length > 0 && confirmPassword.length > 0 && newPassword !== confirmPassword;

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Password</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <div className="flex flex-col gap-1">
          <FieldLabel>Current password</FieldLabel>
          <Input className="w-64" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <FieldLabel>New password</FieldLabel>
          <Input className="w-64" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={8} />
        </div>
        <div className="flex flex-col gap-1">
          <FieldLabel>Confirm new password</FieldLabel>
          <Input className="w-64" type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
        </div>
        {mismatch && <p className="text-xs text-status-critical">Passwords don&apos;t match.</p>}
        {mutation.isError && <p className="text-xs text-status-critical">{(mutation.error as Error).message}</p>}
        {mutation.isSuccess && <p className="text-xs text-status-good">Password updated.</p>}
        <div>
          <Button
            size="sm"
            disabled={!currentPassword || !newPassword || newPassword.length < 8 || mismatch || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            Update password
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function SessionSection() {
  const router = useRouter();

  function handleLogout() {
    clearToken();
    router.replace("/login");
  }

  return (
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Session</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <p className="text-xs text-muted-foreground">Sign out of this device.</p>
        <div>
          <Button size="sm" variant="outline" onClick={handleLogout}>
            Log out
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function DangerZoneSection({ email }: { email: string }) {
  const [confirmText, setConfirmText] = useState("");
  const router = useRouter();

  const mutation = useMutation({
    mutationFn: () => deleteAccount(),
    onSuccess: () => {
      clearToken();
      router.replace("/login");
    },
  });

  return (
    <Card className="border-status-critical/40 px-4">
      <CardHeader className="px-0">
        <CardTitle className="text-status-critical">Danger Zone</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <p className="text-xs text-muted-foreground">
          Permanently deletes your account and every client you own, along with all their data. This cannot be
          undone. Type <span className="font-medium text-foreground">{email}</span> to confirm.
        </p>
        <Input className="w-64" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={email} />
        {mutation.isError && <p className="text-xs text-status-critical">Failed to delete account.</p>}
        <div>
          <Button
            variant="destructive"
            size="sm"
            disabled={confirmText !== email || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? "Deleting…" : "Delete my account"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function AccountClient() {
  const queryClient = useQueryClient();
  const { data: me, isLoading } = useQuery({ queryKey: ["me"], queryFn: getMe });

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <h1 className="text-lg font-semibold">Account Settings</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Your own login and agency profile, separate from any individual client&apos;s settings.
        </p>
      </div>

      {isLoading && <Skeleton className="h-64 w-full" />}
      {me && (
        <>
          <ProfileSection
            agencyName={me.agency_name}
            agencyLogoUrl={me.agency_logo_url}
            email={me.email}
            emailVerified={me.email_verified}
            firstName={me.first_name ?? ""}
            lastName={me.last_name ?? ""}
            username={me.username ?? ""}
          />
          <PasswordSection />
          <MfaSection enabled={!!me.totp_enabled} onChanged={() => queryClient.invalidateQueries({ queryKey: ["me"] })} />
          <SystemStatusSection />
          <AuditLogSection queryKey={["account-audit-log"]} fetcher={getAccountAuditLog} showClientColumn />
          <SessionSection />
          <DangerZoneSection email={me.email} />
        </>
      )}
    </div>
  );
}

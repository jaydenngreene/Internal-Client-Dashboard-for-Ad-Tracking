"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cancelTeamInvite,
  resendTeamInvite,
  buildOnboardingChannel,
  getTeam,
  getTeamAllowlist,
  inviteTeamMember,
  saveTeamAllowlist,
  removeTeamMember,
  ROLE_LABEL,
  updateAccessIds,
  updateTeamMember,
  type Role,
  type TeamData,
  type TeamMember,
} from "@/lib/api";
import { SettingsCard } from "@/components/settings-ui";
import { UserPlus, Users2, MailOpen, BookOpen, Upload, KeyRound, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field-label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { RoleLegend, RoleSelect } from "@/components/role-select";
import { ClientAccessDropdown } from "@/components/client-access-dropdown";

function Avatar({ name, tone = "default" }: { name: string; tone?: "default" | "owner" | "pending" }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");
  return (
    <span
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
        tone === "owner" ? "bg-primary text-primary-foreground" : tone === "pending" ? "border border-dashed border-border text-muted-foreground" : "bg-muted text-foreground"
      )}
    >
      {initials || "?"}
    </span>
  );
}

// The email clients invite on Shopify, Klaviyo, Google and TikTok, and GCG's
// Meta Business ID for partner requests. Kado lists these in a client's Slack
// welcome. Since 2026-12-11 clients add only the owner, who then gives the
// team access himself, so only the owner's row shows these and only he edits.
function AccessIds({
  userId,
  loginEmail,
  accessEmail,
  metaBusinessId,
  canEdit,
}: {
  userId: string;
  loginEmail: string;
  accessEmail: string | null;
  metaBusinessId: string | null;
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState(accessEmail ?? "");
  const [bizId, setBizId] = useState(metaBusinessId ?? "");
  const save = useMutation({
    mutationFn: () => updateAccessIds(userId, { access_email: email.trim(), meta_business_id: bizId.trim() }),
    onSuccess: () => {
      setEditing(false);
      queryClient.invalidateQueries({ queryKey: ["team"] });
    },
  });

  if (!editing) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <KeyRound className="size-3" />
          Access email: {accessEmail || `${loginEmail} (login email)`}
        </span>
        <span>Meta Business ID: {metaBusinessId || "not set"}</span>
        {canEdit && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setEmail(accessEmail ?? "");
              setBizId(metaBusinessId ?? "");
              setEditing(true);
            }}
          >
            Edit
          </Button>
        )}
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <p className="text-xs text-muted-foreground">
        Clients add these when they give GCG access. Kado lists them in each client&apos;s Slack welcome.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <FieldLabel>Access email</FieldLabel>
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={loginEmail} />
          <p className="text-xs text-muted-foreground">
            The email clients invite on Shopify, Klaviyo, Google and TikTok. Leave blank to use your login email.
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <FieldLabel>Meta Business ID</FieldLabel>
          <Input inputMode="numeric" value={bizId} onChange={(e) => setBizId(e.target.value)} placeholder="Digits only" />
          <p className="text-xs text-muted-foreground">
            For Meta partner requests. Where to find it: business.facebook.com &gt; Settings &gt; Business info.
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" size="xs" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(false)}>
          Cancel
        </Button>
        {save.isError && <p className="text-xs text-status-critical">{(save.error as Error).message}</p>}
      </div>
    </form>
  );
}

function AccessFields({
  role,
  allClients,
  clientIds,
  clients,
  onAllClients,
  onClientIds,
}: {
  role: Role;
  allClients: boolean;
  clientIds: string[];
  clients: TeamData["clients"];
  onAllClients: (v: boolean) => void;
  onClientIds: (ids: string[]) => void;
}) {
  const isAdmin = role === "admin";
  return (
    <div className="flex flex-col gap-1">
      <FieldLabel>Clients</FieldLabel>
      <ClientAccessDropdown
        clients={clients}
        allClients={isAdmin || allClients}
        clientIds={clientIds}
        disabled={isAdmin}
        onChange={(next) => {
          onAllClients(next.allClients);
          onClientIds(next.clientIds);
        }}
      />
      {isAdmin && <p className="text-xs text-muted-foreground">Admins always see every client.</p>}
    </div>
  );
}

function InviteForm({ team }: { team: TeamData }) {
  const queryClient = useQueryClient();
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("media_buyer");
  const [allClients, setAllClients] = useState(true);
  const [clientIds, setClientIds] = useState<string[]>([]);
  const [link, setLink] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () =>
      inviteTeamMember({
        email: email.trim().toLowerCase(),
        first_name: firstName.trim(),
        last_name: lastName.trim(),
        role,
        all_clients: role === "admin" ? true : allClients,
        client_ids: clientIds,
      }),
    onSuccess: (res) => {
      setLink(res.link);
      setFirstName("");
      setLastName("");
      setEmail("");
      setClientIds([]);
      queryClient.invalidateQueries({ queryKey: ["team"] });
    },
  });

  const ready =
    firstName.trim() && lastName.trim() && email.trim() && (role === "admin" || allClients || clientIds.length > 0);

  return (
    <SettingsCard
      icon={UserPlus}
      title="Invite a teammate"
      description="They get an email to set their password. Their role decides what they can do; clients decide what they can see."
    >
      <div className="flex flex-col gap-4">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <FieldLabel>First name</FieldLabel>
              <Input value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Last name</FieldLabel>
              <Input value={lastName} onChange={(e) => setLastName(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Email</FieldLabel>
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                required
              />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Role</FieldLabel>
              <RoleSelect value={role} onChange={setRole} />
            </div>
            <AccessFields
              role={role}
              allClients={allClients}
              clientIds={clientIds}
              clients={team.clients}
              onAllClients={setAllClients}
              onClientIds={setClientIds}
            />
          </div>
          <div className="flex justify-end border-t border-border pt-4">
            <Button type="submit" size="sm" disabled={!ready || mutation.isPending}>
              <UserPlus />
              {mutation.isPending ? "Sending…" : "Send invite"}
            </Button>
          </div>
          {mutation.isError && <p className="text-xs text-status-critical">{(mutation.error as Error).message}</p>}
        </form>

        {link && (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <p className="mb-1 font-medium text-foreground">Invite sent.</p>
            <p className="mb-2 text-muted-foreground">
              They&apos;ll get an email to set their password. If it doesn&apos;t arrive, send them this link (expires in 7 days):
            </p>
            <div className="flex items-center gap-2">
              <Input readOnly value={link} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button size="xs" variant="outline" onClick={() => navigator.clipboard.writeText(link)}>
                Copy
              </Button>
            </div>
          </div>
        )}

        <details className="group rounded-lg border border-border bg-muted/20 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground group-open:mb-2">What each role can do</summary>
          <RoleLegend />
        </details>
      </div>
    </SettingsCard>
  );
}

function MemberRow({ member, team }: { member: TeamMember; team: TeamData }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [allClients, setAllClients] = useState(member.all_clients);
  const [clientIds, setClientIds] = useState(member.clients.map((c) => c.client_id));
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["team"] });

  const roleMutation = useMutation({
    mutationFn: (role: Role) => updateTeamMember(member.user_id, { role }),
    onSuccess: refresh,
  });
  const accessMutation = useMutation({
    mutationFn: () => updateTeamMember(member.user_id, { all_clients: allClients, client_ids: clientIds }),
    onSuccess: () => {
      setEditing(false);
      refresh();
    },
  });
  const removeMutation = useMutation({
    mutationFn: () => removeTeamMember(member.user_id),
    onSuccess: refresh,
  });
  const [confirmRemove, setConfirmRemove] = useState(false);
  // Removing someone needs YES typed in capitals (2026-12-26), like typing the name to delete a client.
  const [removeText, setRemoveText] = useState("");
  const closeRemove = () => {
    setConfirmRemove(false);
    setRemoveText("");
  };

  const access =
    member.role === "admin" || member.all_clients
      ? "All clients"
      : member.clients.length === 0
        ? "No clients yet"
        : member.clients.map((c) => c.name).join(", ");

  const error = (roleMutation.error ?? accessMutation.error ?? removeMutation.error) as Error | null;

  return (
    <li className="flex flex-col gap-3 px-5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar name={member.name} />
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{member.name}</p>
            <p className="truncate text-xs text-muted-foreground">{member.email}</p>
            <p className="truncate text-[11px] text-muted-foreground/80">{access}</p>
          </div>
        </div>
        {team.can_manage ? (
          <div className="flex items-center gap-2">
            <RoleSelect value={member.role} disabled={roleMutation.isPending} onChange={(r) => roleMutation.mutate(r)} />
            {member.role !== "admin" && (
              <Button size="xs" variant="outline" onClick={() => setEditing((v) => !v)}>
                {editing ? "Close" : "Client access"}
              </Button>
            )}
            {!confirmRemove && (
              <Button size="xs" variant="ghost" className="text-status-critical" onClick={() => setConfirmRemove(true)}>
                Remove
              </Button>
            )}
          </div>
        ) : (
          <Badge variant="secondary">{ROLE_LABEL[member.role]}</Badge>
        )}
      </div>
      {team.can_manage && confirmRemove && (
        <div className="flex flex-col gap-2 rounded-lg border border-status-critical/40 bg-status-critical/5 p-3">
          <p className="text-sm font-medium">Are you sure you want to remove {member.name} from Kado?</p>
          <p className="text-xs text-muted-foreground">
            They lose access to Kado and every client right away. To add them back you&apos;d send a new invite. Type{" "}
            <span className="font-medium text-foreground">YES</span> in capitals to confirm.
          </p>
          <Input
            className="w-40"
            value={removeText}
            onChange={(e) => setRemoveText(e.target.value)}
            placeholder="YES"
            autoFocus
            aria-label={`Type YES to remove ${member.name}`}
          />
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="destructive"
              disabled={removeText !== "YES" || removeMutation.isPending}
              onClick={() => removeMutation.mutate()}
            >
              {removeMutation.isPending ? "Removing" : `Yes, remove ${member.name}`}
            </Button>
            <Button size="xs" variant="ghost" onClick={closeRemove}>
              No, keep them
            </Button>
          </div>
        </div>
      )}
      {editing && (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:ml-12">
          <AccessFields
            role={member.role}
            allClients={allClients}
            clientIds={clientIds}
            clients={team.clients}
            onAllClients={setAllClients}
            onClientIds={setClientIds}
          />
          <div>
            <Button
              size="xs"
              disabled={accessMutation.isPending || (!allClients && clientIds.length === 0)}
              onClick={() => accessMutation.mutate()}
            >
              Save access
            </Button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-status-critical">{error.message}</p>}
    </li>
  );
}

const splitList = (v: string) =>
  v
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

// Who counts as GCG (2026-12-14): only these email domains can get a Kado
// login or alert emails; alert SMS only goes to these phones. An empty phone
// list means "not set up yet": SMS keeps working and Kado logs each one.
function TeamAllowlistCard() {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ["team-allowlist"], queryFn: getTeamAllowlist });
  const [domains, setDomains] = useState<string | null>(null);
  const [phones, setPhones] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () =>
      saveTeamAllowlist({
        domains: splitList(domains ?? data?.domains.join("\n") ?? ""),
        phones: splitList(phones ?? data?.phones.join("\n") ?? ""),
      }),
    onSuccess: (next) => {
      queryClient.setQueryData(["team-allowlist"], next);
      setDomains(null);
      setPhones(null);
    },
  });
  return (
    <SettingsCard
      icon={ShieldCheck}
      title="GCG team only"
      description="Kado is internal. Only these email domains can get a Kado login or alert emails, and alert texts only go to these phones."
      footer={
        <>
          {save.isError && <p className="mr-auto text-xs text-status-critical">{(save.error as Error).message}</p>}
          {save.isSuccess && <p className="mr-auto text-xs text-status-good">Saved.</p>}
          <Button size="sm" disabled={save.isPending || (domains === null && phones === null)} onClick={() => save.mutate()}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="allow-domains">Email domains (one per line)</FieldLabel>
          <textarea
            id="allow-domains"
            className="min-h-20 rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
            value={domains ?? data?.domains.join("\n") ?? ""}
            onChange={(e) => setDomains(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="allow-phones">Team phones for alert texts (one per line)</FieldLabel>
          <textarea
            id="allow-phones"
            className="min-h-20 rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
            placeholder="+15551234567"
            value={phones ?? data?.phones.join("\n") ?? ""}
            onChange={(e) => setPhones(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">Empty = not set up yet: alert texts keep going out and each one is logged.</p>
        </div>
      </div>
    </SettingsCard>
  );
}

function OnboardingChannelCard() {
  const [files, setFiles] = useState<File[]>([]);
  const build = useMutation({ mutationFn: () => buildOnboardingChannel(files), onSuccess: () => setFiles([]) });
  return (
    <SettingsCard
      icon={BookOpen}
      title="SOPs and employee onboarding"
      description="Posts every SOP in #gcg-sops with a pinned index (what each one is and when to use it), and a pinned welcome in #gcg-employee-onboarding (Kado login, roles, Slack channels) that links to #gcg-sops. Pick the files from E:\GCG Internal Docs\SOPs. Run it again to post new or updated SOPs; Kado's old posts are removed."
      footer={
        <>
          {build.isSuccess && (
            <p className="mr-auto text-xs text-status-good">
              #{build.data.channel} updated, {build.data.posted} file
              {build.data.posted === 1 ? "" : "s"} posted in #{build.data.sops_channel ?? "gcg-sops"}
              {build.data.replaced ? `, ${build.data.replaced} old post${build.data.replaced === 1 ? "" : "s"} removed` : ""}.
            </p>
          )}
          {build.isError && <p className="mr-auto text-xs text-status-critical">{(build.error as Error).message}</p>}
          <input
            id="sop-files"
            type="file"
            multiple
            accept=".docx,.md,.pdf"
            className="hidden"
            onChange={(e) => {
              setFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <Button size="sm" variant="outline" onClick={() => document.getElementById("sop-files")?.click()}>
            <Upload />
            {files.length ? `${files.length} file${files.length === 1 ? "" : "s"} picked` : "Pick SOP files"}
          </Button>
          <Button size="sm" disabled={!files.length || build.isPending} onClick={() => build.mutate()}>
            {build.isPending ? "Building…" : "Build channel & post"}
          </Button>
        </>
      }
    >
      <p className="text-xs text-muted-foreground">Posting replaces the SOPs Kado posted before.</p>
      {files.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
          {files.map((f) => (
            <li key={f.name} className="font-mono">
              {f.name}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsCard>
  );
}

export function TeamClient() {
  const queryClient = useQueryClient();
  const { data: team, isLoading, error } = useQuery({ queryKey: ["team"], queryFn: getTeam });
  const cancelMutation = useMutation({
    mutationFn: cancelTeamInvite,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["team"] }),
  });
  // Resend: a fresh link by email; the new link is shown too, to send by hand.
  const [resent, setResent] = useState<{ email: string; link: string } | null>(null);
  const resendMutation = useMutation({
    mutationFn: (i: { id: string; email: string }) => resendTeamInvite(i.id).then((r) => ({ email: i.email, link: r.link })),
    onSuccess: (r) => {
      setResent(r);
      queryClient.invalidateQueries({ queryKey: ["team"] });
    },
  });

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4 md:p-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Team</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Everyone at {team?.owner?.agency_name || "your agency"} who can log in to Kado, and what they can do. Each person has
          their own login. Removing someone ends their access right away.
        </p>
      </div>

      {isLoading && <Skeleton className="h-64 w-full" />}
      {error && <p className="text-sm text-status-critical">{(error as Error).message}</p>}

      {team && (
        <>
          <SettingsCard
            icon={Users2}
            title="People"
            description={`${(team.members.length + (team.owner ? 1 : 0))} ${team.members.length + (team.owner ? 1 : 0) === 1 ? "person" : "people"} with access`}
            flush
          >
            <div>
              <ul className="flex flex-col divide-y divide-border">
                {team.owner && (
                  <li className="flex flex-col gap-3 px-5 py-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <Avatar name={team.owner.name} tone="owner" />
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{team.owner.name}</p>
                          <p className="truncate text-xs text-muted-foreground">{team.owner.email}</p>
                          <p className="truncate text-[11px] text-muted-foreground/80">All clients</p>
                        </div>
                      </div>
                      <Badge>Owner</Badge>
                    </div>
                    <div className="sm:ml-12">
                      <AccessIds
                        userId={team.owner.user_id}
                        loginEmail={team.owner.email}
                        accessEmail={team.owner.access_email}
                        metaBusinessId={team.owner.meta_business_id}
                        canEdit={team.owner.user_id === team.my_user_id}
                      />
                    </div>
                  </li>
                )}
                {team.members.map((m) => (
                  <MemberRow key={m.user_id} member={m} team={team} />
                ))}
              </ul>
              {team.members.length === 0 && (
                <p className="border-t border-border px-5 py-4 text-sm text-muted-foreground">No one else yet. Invite your first teammate below.</p>
              )}
              {!team.can_manage && (
                <p className="border-t border-border bg-muted/30 px-5 py-3 text-xs text-muted-foreground">
                  Your role: {ROLE_LABEL[team.my_role]}. Only admins can invite people or change roles.
                </p>
              )}
            </div>
          </SettingsCard>

          {team.can_manage && team.invites.length > 0 && (
            <SettingsCard
              icon={MailOpen}
              title="Pending invites"
              description="Invites expire after 7 days. Resend sends a fresh link (good for 7 more days) and the old one stops working."
              flush
            >
              <div>
                {resent && (
                  <div className="flex flex-col gap-1 border-b border-border px-5 py-3 text-xs">
                    <span>Sent again to {resent.email}. You can also send them this link yourself:</span>
                    <input readOnly value={resent.link} onFocus={(e) => e.currentTarget.select()} className="w-full rounded border border-border bg-muted px-2 py-1 font-mono" />
                  </div>
                )}
                {resendMutation.error && (
                  <p className="border-b border-border px-5 py-3 text-xs text-destructive">{(resendMutation.error as Error).message}</p>
                )}
                <ul className="flex flex-col divide-y divide-border">
                  {team.invites.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                      <div className="flex min-w-0 items-center gap-3">
                      <Avatar name={`${i.first_name} ${i.last_name}`} tone="pending" />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">
                          {i.first_name} {i.last_name}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {i.email} · {ROLE_LABEL[i.role]} ·{" "}
                          {i.all_clients
                            ? "All clients"
                            : team.clients.filter((c) => i.client_ids.includes(c.id)).map((c) => c.name).join(", ")}{" "}
                          {i.expired ? (
                            <span className="text-destructive">· expired {new Date(i.expires_at).toLocaleDateString()}</span>
                          ) : (
                            <>· expires {new Date(i.expires_at).toLocaleDateString()}</>
                          )}
                        </p>
                      </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button size="xs" variant="outline" disabled={resendMutation.isPending} onClick={() => resendMutation.mutate({ id: i.id, email: i.email })}>
                          {resendMutation.isPending && resendMutation.variables?.id === i.id ? "Sending" : "Resend invite"}
                        </Button>
                        <Button size="xs" variant="ghost" disabled={cancelMutation.isPending} onClick={() => cancelMutation.mutate(i.id)}>
                          Cancel invite
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </SettingsCard>
          )}

          {team.can_manage && <InviteForm team={team} />}
          {team.can_manage && <TeamAllowlistCard />}
          {team.can_manage && <OnboardingChannelCard />}
        </>
      )}
    </div>
  );
}

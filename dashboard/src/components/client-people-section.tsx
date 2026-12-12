"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  addCollaborator,
  getCollaborators,
  removeCollaborator,
  canManageRole,
  ROLE_LABEL,
  roleAtLeast,
  updateCollaboratorRole,
  type EffectiveRole,
  type Role,
} from "@/lib/api";
import { SettingsCard } from "@/components/settings-ui";
import { Users2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field-label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { RoleLegend, RoleSelect } from "@/components/role-select";

// 2026-12-08: who can see this client and what each person can do. Everyone
// with access sees the list; admins and the owner can change it, and so can
// account leads (2026-12-11) for anyone up to account lead.
export function ClientPeopleSection({ clientId, myRole }: { clientId: string; myRole: EffectiveRole | null | undefined }) {
  const queryClient = useQueryClient();
  const canManage = roleAtLeast(myRole, "account_lead");
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [role, setRole] = useState<Role>("media_buyer");
  const [inviteLink, setInviteLink] = useState<string | null>(null);

  const { data: people, isLoading } = useQuery({
    queryKey: ["collaborators", clientId],
    queryFn: () => getCollaborators(clientId),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["collaborators", clientId] });

  const addMutation = useMutation({
    mutationFn: () =>
      addCollaborator(clientId, {
        email: email.trim().toLowerCase(),
        role,
        first_name: firstName.trim() || undefined,
        last_name: lastName.trim() || undefined,
      }),
    onSuccess: (res) => {
      setInviteLink(res.invited ? (res.link ?? null) : null);
      setEmail("");
      setFirstName("");
      setLastName("");
      refresh();
    },
  });
  const roleMutation = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) => updateCollaboratorRole(clientId, userId, role),
    onSuccess: refresh,
  });
  const removeMutation = useMutation({
    mutationFn: (userId: string) => removeCollaborator(clientId, userId),
    onSuccess: refresh,
  });

  const error = (addMutation.error ?? roleMutation.error ?? removeMutation.error) as Error | null;

  return (
    <SettingsCard title="People &amp; roles" icon={Users2}>
      <div className="flex flex-col gap-4">
        <p className="text-xs text-muted-foreground">
          Everyone who can see this client. People marked <span className="font-medium text-foreground">All clients</span> get
          access from the <Link href="/team" className="underline underline-offset-2">Team page</Link>; give them a different role
          here to raise it for this client only.
          {myRole && (
            <>
              {" "}Your role here: <span className="font-medium text-foreground">{ROLE_LABEL[myRole]}</span>.
            </>
          )}
        </p>

        {isLoading && <Skeleton className="h-16 w-full" />}
        {people && (
          <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {people.map((p) => (
              <li key={`${p.source}-${p.user_id}`} className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium">{p.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{p.email}</p>
                </div>
                <div className="flex items-center gap-2">
                  {p.source === "team" && (
                    <Badge variant="outline" className="text-[10px]">
                      All clients
                    </Badge>
                  )}
                  {p.source === "owner" || !canManageRole(myRole, p.role) ? (
                    <Badge variant="secondary">{ROLE_LABEL[p.role]}</Badge>
                  ) : (
                    <RoleSelect
                      value={p.role as Role}
                      actorRole={myRole}
                      disabled={roleMutation.isPending}
                      onChange={(r) => roleMutation.mutate({ userId: p.user_id, role: r })}
                    />
                  )}
                  {canManageRole(myRole, p.role) && p.source === "client" && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={removeMutation.isPending}
                      onClick={() => removeMutation.mutate(p.user_id)}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        {canManage && (
          <form
            className="flex flex-col gap-3 rounded-lg border border-dashed border-border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              addMutation.mutate();
            }}
          >
            <p className="text-sm font-medium">Add someone to this client only</p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex flex-col gap-1">
                <FieldLabel>First name</FieldLabel>
                <Input className="w-36" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <FieldLabel>Last name</FieldLabel>
                <Input className="w-36" value={lastName} onChange={(e) => setLastName(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <FieldLabel>Email</FieldLabel>
                <Input
                  className="w-60"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                  required
                />
              </div>
              <div className="flex flex-col gap-1">
                <FieldLabel>Role</FieldLabel>
                <RoleSelect value={role} onChange={setRole} actorRole={myRole} />
              </div>
              <Button type="submit" size="sm" disabled={addMutation.isPending || !email.trim()}>
                {addMutation.isPending ? "Adding…" : "Add"}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              If they don&apos;t have a Kado login yet, they get an email invite to set their password (name required).
            </p>
            <RoleLegend />
          </form>
        )}

        {inviteLink && (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <p className="mb-1 font-medium text-foreground">Invite sent.</p>
            <p className="mb-2 text-muted-foreground">If the email doesn&apos;t arrive, send them this link (expires in 7 days):</p>
            <div className="flex items-center gap-2">
              <Input readOnly value={inviteLink} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button size="xs" variant="outline" onClick={() => navigator.clipboard.writeText(inviteLink)}>
                Copy
              </Button>
            </div>
          </div>
        )}
        {error && <p className="text-xs text-status-critical">{error.message}</p>}
      </div>
    </SettingsCard>
  );
}

"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cancelTeamInvite,
  getTeam,
  inviteTeamMember,
  removeTeamMember,
  ROLE_LABEL,
  updateTeamMember,
  type Role,
  type TeamData,
  type TeamMember,
} from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field-label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { RoleLegend, RoleSelect } from "@/components/role-select";

function ClientPicker({
  clients,
  selected,
  onChange,
}: {
  clients: TeamData["clients"];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5">
      {clients.map((c) => (
        <label key={c.id} className="flex items-center gap-1.5 text-sm">
          <input
            type="checkbox"
            checked={selected.includes(c.id)}
            onChange={(e) => onChange(e.target.checked ? [...selected, c.id] : selected.filter((id) => id !== c.id))}
          />
          {c.name}
        </label>
      ))}
    </div>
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
  if (role === "admin") {
    return <p className="text-xs text-muted-foreground">Admins always see every client, including new ones.</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-4 text-sm">
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={allClients} onChange={() => onAllClients(true)} />
          All clients (including new ones)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={!allClients} onChange={() => onAllClients(false)} />
          Only these clients
        </label>
      </div>
      {!allClients && <ClientPicker clients={clients} selected={clientIds} onChange={onClientIds} />}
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
    <Card className="px-4">
      <CardHeader className="px-0">
        <CardTitle>Invite someone</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <FieldLabel>First name</FieldLabel>
              <Input className="w-40" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Last name</FieldLabel>
              <Input className="w-40" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1">
              <FieldLabel>Email</FieldLabel>
              <Input
                className="w-64"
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
          </div>
          <AccessFields
            role={role}
            allClients={allClients}
            clientIds={clientIds}
            clients={team.clients}
            onAllClients={setAllClients}
            onClientIds={setClientIds}
          />
          <div>
            <Button type="submit" size="sm" disabled={!ready || mutation.isPending}>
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

        <div className="border-t border-border pt-3">
          <RoleLegend />
        </div>
      </CardContent>
    </Card>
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

  const access =
    member.role === "admin" || member.all_clients
      ? "All clients"
      : member.clients.length === 0
        ? "No clients yet"
        : member.clients.map((c) => c.name).join(", ");

  const error = (roleMutation.error ?? accessMutation.error ?? removeMutation.error) as Error | null;

  return (
    <li className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{member.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {member.email} · {access}
          </p>
        </div>
        {team.can_manage ? (
          <div className="flex items-center gap-2">
            <RoleSelect value={member.role} disabled={roleMutation.isPending} onChange={(r) => roleMutation.mutate(r)} />
            {member.role !== "admin" && (
              <Button size="xs" variant="outline" onClick={() => setEditing((v) => !v)}>
                Clients
              </Button>
            )}
            {confirmRemove ? (
              <>
                <Button size="xs" variant="destructive" disabled={removeMutation.isPending} onClick={() => removeMutation.mutate()}>
                  Confirm remove
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setConfirmRemove(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button size="xs" variant="outline" onClick={() => setConfirmRemove(true)}>
                Remove
              </Button>
            )}
          </div>
        ) : (
          <Badge variant="secondary">{ROLE_LABEL[member.role]}</Badge>
        )}
      </div>
      {editing && (
        <div className="flex flex-col gap-2 rounded-md border border-dashed border-border p-3">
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

export function TeamClient() {
  const queryClient = useQueryClient();
  const { data: team, isLoading, error } = useQuery({ queryKey: ["team"], queryFn: getTeam });
  const cancelMutation = useMutation({
    mutationFn: cancelTeamInvite,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["team"] }),
  });

  return (
    <div className="flex max-w-4xl flex-col gap-6 p-6">
      <div>
        <h1 className="text-lg font-semibold">Team</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Everyone at {team?.owner?.agency_name || "your agency"} who can log in to Kado, and what they can do. Each person has
          their own login. Removing someone ends their access right away.
        </p>
      </div>

      {isLoading && <Skeleton className="h-64 w-full" />}
      {error && <p className="text-sm text-status-critical">{(error as Error).message}</p>}

      {team && (
        <>
          <Card className="px-4">
            <CardHeader className="px-0">
              <CardTitle>People</CardTitle>
            </CardHeader>
            <CardContent className="px-0">
              <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                {team.owner && (
                  <li className="flex items-center justify-between gap-2 p-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{team.owner.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{team.owner.email} · All clients</p>
                    </div>
                    <Badge variant="secondary">Owner</Badge>
                  </li>
                )}
                {team.members.map((m) => (
                  <MemberRow key={m.user_id} member={m} team={team} />
                ))}
              </ul>
              {team.members.length === 0 && (
                <p className="mt-3 text-sm text-muted-foreground">No one else yet. Invite your first teammate below.</p>
              )}
              {!team.can_manage && (
                <p className="mt-3 text-xs text-muted-foreground">
                  Your role: {ROLE_LABEL[team.my_role]}. Only admins can invite people or change roles.
                </p>
              )}
            </CardContent>
          </Card>

          {team.can_manage && team.invites.length > 0 && (
            <Card className="px-4">
              <CardHeader className="px-0">
                <CardTitle>Pending invites</CardTitle>
              </CardHeader>
              <CardContent className="px-0">
                <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                  {team.invites.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">
                          {i.first_name} {i.last_name}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {i.email} · {ROLE_LABEL[i.role]} ·{" "}
                          {i.all_clients
                            ? "All clients"
                            : team.clients.filter((c) => i.client_ids.includes(c.id)).map((c) => c.name).join(", ")}{" "}
                          · expires {new Date(i.expires_at).toLocaleDateString()}
                        </p>
                      </div>
                      <Button size="xs" variant="outline" disabled={cancelMutation.isPending} onClick={() => cancelMutation.mutate(i.id)}>
                        Cancel invite
                      </Button>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          {team.can_manage && <InviteForm team={team} />}
        </>
      )}
    </div>
  );
}

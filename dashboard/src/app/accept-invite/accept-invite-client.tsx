"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import { acceptInvite, getInvite, type InviteInfo } from "@/lib/api";
import { setToken } from "@/lib/auth";
import { AuthShell } from "@/components/auth-shell";
import { CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field-label";
import { Skeleton } from "@/components/ui/skeleton";

export function AcceptInviteClient() {
  const token = useSearchParams().get("token") ?? "";
  const { data: invite, isLoading, error } = useQuery({
    queryKey: ["invite", token],
    queryFn: () => getInvite(token),
    enabled: !!token,
    retry: false,
  });

  return (
    <AuthShell>
      <CardHeader className="px-0">
        <CardTitle className="text-lg">Join your team on Kado</CardTitle>
        {invite && (
          <p className="text-sm text-muted-foreground">
            You&apos;ve been invited to {invite.agency_name || "the team"} as{" "}
            <span className="font-medium text-foreground">{invite.role_label}</span>
            {invite.all_clients ? ", with access to all clients." : "."}
          </p>
        )}
      </CardHeader>
      <CardContent className="px-0 pb-5">
        {!token ? (
          <p className="text-sm text-status-critical">This link is missing its invite code.</p>
        ) : isLoading ? (
          <Skeleton className="h-48 w-full" />
        ) : error ? (
          <p className="text-sm text-status-critical">{(error as Error).message}</p>
        ) : invite ? (
          <InviteForm invite={invite} token={token} />
        ) : null}
      </CardContent>
    </AuthShell>
  );
}

function InviteForm({ invite, token }: { invite: InviteInfo; token: string }) {
  const router = useRouter();
  const [firstName, setFirstName] = useState(invite.first_name);
  const [lastName, setLastName] = useState(invite.last_name);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");


  const mutation = useMutation({
    mutationFn: () => acceptInvite({ token, password, first_name: firstName.trim(), last_name: lastName.trim() }),
    onSuccess: (result) => {
      if ("mfaRequired" in result) {
        // Their existing login has 2FA: access is granted, finish at the normal login.
        router.replace("/login");
        return;
      }
      setToken(result.token);
      router.replace("/agency");
    },
  });

  const newAccount = !invite.has_account;
  const mismatch = newAccount && confirm.length > 0 && password !== confirm;
  const ready =
    firstName.trim() && lastName.trim() && password.length >= (newAccount ? 8 : 1) && (!newAccount || password === confirm);

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        mutation.mutate();
      }}
    >
      <div className="flex flex-col gap-1">
        <FieldLabel>Email</FieldLabel>
        <Input value={invite.email} readOnly disabled />
      </div>
      <div className="flex gap-2">
        <div className="flex flex-1 flex-col gap-1">
          <FieldLabel>First name</FieldLabel>
          <Input value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
        </div>
        <div className="flex flex-1 flex-col gap-1">
          <FieldLabel>Last name</FieldLabel>
          <Input value={lastName} onChange={(e) => setLastName(e.target.value)} required />
        </div>
      </div>
      {newAccount ? (
        <>
          <div className="flex flex-col gap-1">
            <FieldLabel>Create a password</FieldLabel>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} required />
            <p className="text-xs text-muted-foreground">At least 8 characters.</p>
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>Confirm password</FieldLabel>
            <Input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
          </div>
          {mismatch && <p className="text-xs text-status-critical">Passwords don&apos;t match.</p>}
        </>
      ) : (
        <div className="flex flex-col gap-1">
          <FieldLabel>Your current Kado password</FieldLabel>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <p className="text-xs text-muted-foreground">This email already has a login. Enter its password to accept.</p>
        </div>
      )}
      {mutation.isError && <p className="text-xs text-status-critical">{(mutation.error as Error).message}</p>}
      <Button type="submit" disabled={!ready || mutation.isPending}>
        {mutation.isPending ? "Joining…" : "Accept invite"}
      </Button>
    </form>
  );
}

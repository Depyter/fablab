// Sign-in gate for the admin shell. Email+password (preview/dev) and
// Google OAuth (production) both land on /admin/today. On email success
// we reload so the Convex query re-runs with the new session.
import { Globe, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { authClient } from "@/lib/auth-client";

export function SignInPanel({ reason }: { reason?: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"email" | "google" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function signInWithEmail(event: React.FormEvent) {
    event.preventDefault();
    setBusy("email");
    setError(null);
    try {
      const result = await authClient.signIn.email({
        email: email.trim(),
        password,
      });
      if (result.error) {
        setError(result.error.message ?? "Sign-in failed. Please try again.");
        return;
      }
      window.location.reload();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Sign-in failed. Please try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function signInWithGoogle() {
    setBusy("google");
    setError(null);
    try {
      const result = await authClient.signIn.social({
        provider: "google",
        callbackURL: "/admin/today",
      });
      if (result.error) {
        setError(result.error.message ?? "Google sign-in failed.");
        toast.error("Google sign-in failed");
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Google sign-in failed. Please try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm rounded-2xl">
        <CardHeader className="items-center text-center">
          <Avatar size="lg">
            <AvatarFallback className="bg-sidebar-primary text-sidebar-primary-foreground">
              FL
            </AvatarFallback>
          </Avatar>
          <CardTitle className="text-xl font-medium tracking-tight">
            FabLab Admin
          </CardTitle>
          <CardDescription>
            {reason ?? "Sign in with a FabLab staff account to continue."}
          </CardDescription>
          <p className="font-mono text-[11px] tracking-widest text-muted-foreground">
            MAIN LAB · STAFF
          </p>
        </CardHeader>
        <CardContent>
          <form onSubmit={signInWithEmail} className="grid gap-4">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="admin-email">Email</FieldLabel>
                <Input
                  id="admin-email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@fablab.example"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="admin-password">Password</FieldLabel>
                <Input
                  id="admin-password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="••••••••"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
              </Field>
            </FieldGroup>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <Button type="submit" disabled={busy !== null} className="w-full">
              {busy === "email" ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Sign in with email
            </Button>
          </form>
          <div className="my-4 flex items-center gap-3">
            <Separator className="flex-1" />
            <span className="text-xs text-muted-foreground">or</span>
            <Separator className="flex-1" />
          </div>
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={busy !== null}
            onClick={signInWithGoogle}
          >
            {busy === "google" ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Globe />
            )}
            Continue with Google
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

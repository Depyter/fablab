// Sign-in gate for the admin shell. Email+password (preview/dev) and
// Google OAuth (production) both land on /admin/today. On email success
// we reload so the Convex query re-runs with the new session.
import { Globe, LoaderCircle } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { ThemeToggle } from "@/components/theme-toggle";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";

function errorMessageFrom(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message.trim() !== ""
    ? caught.message
    : fallback;
}

export function SignInPanel({ reason }: { reason?: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"email" | "google" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function signInWithEmail(event: SubmitEvent<HTMLFormElement>) {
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
      setError(errorMessageFrom(caught, "Sign-in failed. Please try again."));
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
        errorCallbackURL: `${window.location.origin}/admin`,
      });
      if (result.error) {
        setError(result.error.message ?? "Google sign-in failed.");
        toast.error("Google sign-in failed");
      }
    } catch (caught) {
      setError(
        errorMessageFrom(caught, "Google sign-in failed. Please try again."),
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="relative flex min-h-svh items-center justify-center bg-background p-4">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-sm">
        <Card>
          <CardHeader>
            <Avatar size="lg">
              <AvatarFallback>FL</AvatarFallback>
            </Avatar>
            <h1 className="text-xl font-semibold tracking-tight">
              FabLab Admin
            </h1>
            <CardDescription>
              {reason ?? "Sign in with a FabLab staff account to continue."}
            </CardDescription>
            <p className="text-xs font-medium text-muted-foreground">
              Main Lab · Staff
            </p>
          </CardHeader>
          <CardContent>
            <div className="grid gap-4">
              <form
                onSubmit={(event) => {
                  void signInWithEmail(event);
                }}
                className="grid gap-4"
              >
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
                <Button type="submit" disabled={busy !== null}>
                  {busy === "email" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  Sign in with email
                </Button>
              </form>
              <FieldSeparator>or</FieldSeparator>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  void signInWithGoogle();
                }}
              >
                {busy === "google" ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Globe />
                )}
                Continue with Google
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

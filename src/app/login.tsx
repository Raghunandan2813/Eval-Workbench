"use client";
import { useActionState } from "react";
import { signIn } from "./session";
import { Layers } from "lucide-react";
export function Login() {
  const [message, action, pending] = useActionState(signIn, "");
  return (
    <main>
      <div className="brand mb-8">
        <Layers />
        Eval Workbench
      </div>
      <form action={action} className="panel form mx-auto">
        <h1>Sign in</h1>
        <p>Keep your datasets, prompts and results in your own workspace.</p>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <label>
          Password
          <input
            type="password"
            name="password"
            minLength={10}
            maxLength={128}
            required
            placeholder="At least 10 characters"
          />
        </label>
        <p aria-live="polite">{message}</p>
        <button name="mode" value="login" disabled={pending}>
          Sign in
        </button>
        <button
          className="secondary"
          name="mode"
          value="register"
          disabled={pending}
        >
          Create account
        </button>
      </form>
    </main>
  );
}

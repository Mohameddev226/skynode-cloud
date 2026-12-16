'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import api from '@/lib/api';

/** Verification tokens are 64 hex characters (see the API's AuthService.verifyEmail). */
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

type State = 'verifying' | 'verified' | 'invalid' | 'error';

function VerifyEmail() {
  const searchParams = useSearchParams();
  const [state, setState] = useState<State>('verifying');
  const [message, setMessage] = useState<string | null>(null);
  // The token is single use: send it once even when React runs effects twice in development.
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;

    const token = searchParams.get('token') ?? '';
    window.history.replaceState(null, '', '/verify-email');
    if (!TOKEN_PATTERN.test(token)) {
      setState('invalid');
      return;
    }

    void api.post('/api/v1/auth/verify-email', { token }).then((res) => {
      if (res.success) {
        setState('verified');
      } else if (res.error?.status === 400) {
        setState('invalid');
      } else {
        setState('error');
        setMessage(res.error?.message ?? null);
      }
    });
  }, [searchParams]);

  if (state === 'verifying') {
    return (
      <Card>
        <CardHeader className="space-y-1 text-center">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
          <CardTitle className="text-xl">Verifying your email…</CardTitle>
        </CardHeader>
      </Card>
    );
  }

  if (state === 'verified') {
    return (
      <Card>
        <CardHeader className="space-y-1 text-center">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
            <CheckCircle2 className="h-6 w-6 text-primary" />
          </div>
          <CardTitle className="text-xl">Email verified</CardTitle>
          <CardDescription>Your email address has been confirmed.</CardDescription>
        </CardHeader>
        <CardFooter>
          <Button asChild className="w-full">
            <Link href="/projects">Continue to SkyNode Cloud</Link>
          </Button>
        </CardFooter>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="space-y-1 text-center">
        <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10">
          <XCircle className="h-6 w-6 text-destructive" />
        </div>
        <CardTitle className="text-xl">
          {state === 'invalid' ? 'Invalid or expired link' : 'Could not verify your email'}
        </CardTitle>
        <CardDescription>
          {state === 'invalid'
            ? 'This verification link is incomplete, expired (links are valid for 24 hours) or already used.'
            : message ?? 'Something went wrong. Please try again later.'}
        </CardDescription>
      </CardHeader>
      <CardFooter>
        <Button asChild variant="outline" className="w-full">
          <Link href="/login">Back to sign in</Link>
        </Button>
      </CardFooter>
    </Card>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-muted-foreground">Loading...</div>}>
      <VerifyEmail />
    </Suspense>
  );
}

'use client';

import * as React from 'react';
import {
  Laptop,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import api from '@/lib/api';
import { formatRelativeTime } from '@/lib/utils';

interface AdminSessionItem {
  id: string;
  user_id: string;
  user_email?: string;
  user_name?: string | null;
  active_tenant_id: string | null;
  active_tenant_slug?: string | null;
  user_agent: string | null;
  ip: string | null;
  created_at: string;
  updated_at: string;
  refresh_token_expires_at: string;
}

export function SessionsSecurityCard({ slug }: { slug: string }) {
  const [sessions, setSessions] = React.useState<AdminSessionItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const fetchSessions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await api.get<AdminSessionItem[]>(`/api/v1/projects/${slug}/auth/admin/sessions`);
    if (!res.success) {
      setError(res.error?.message ?? 'Failed to load active sessions');
    } else {
      setSessions(Array.isArray(res.data) ? res.data : []);
    }
    setLoading(false);
  }, [slug]);

  React.useEffect(() => {
    fetchSessions();
  }, [fetchSessions]);

  async function handleRevokeSession(sessionId: string) {
    setRevokingId(sessionId);
    setError(null);
    const res = await api.delete(`/api/v1/projects/${slug}/auth/admin/sessions/${sessionId}`);
    if (!res.success) {
      setError(res.error?.message ?? 'Failed to revoke session');
    } else {
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    }
    setRevokingId(null);
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Laptop className="h-4 w-4 text-primary" />
                Active Application Sessions
              </CardTitle>
              <CardDescription>
                Inspect active end-user refresh sessions and immediately revoke compromised or stale devices.
              </CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={fetchSessions} disabled={loading} className="h-8 gap-1.5 text-xs">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && (
            <div className="p-2.5 text-xs bg-destructive/10 text-destructive rounded-md">{error}</div>
          )}

          {loading ? (
            <p className="text-xs text-muted-foreground py-4 text-center">Loading active sessions...</p>
          ) : sessions.length === 0 ? (
            <p className="text-xs text-muted-foreground py-6 text-center">
              No active end-user sessions currently recorded for this project.
            </p>
          ) : (
            <div className="divide-y divide-border rounded-md border border-border">
              {sessions.map((session) => (
                <div
                  key={session.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 text-xs hover:bg-muted/30"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-sm truncate">
                        {session.user_email ?? session.user_id}
                      </span>
                      {session.active_tenant_slug && (
                        <Badge variant="outline" className="text-[11px] font-mono">
                          tenant: {session.active_tenant_slug}
                        </Badge>
                      )}
                      {session.ip && (
                        <Badge variant="secondary" className="text-[11px] font-mono">
                          {session.ip}
                        </Badge>
                      )}
                    </div>
                    <p className="text-muted-foreground truncate">
                      {session.user_agent || 'API / SDK client'} · Active {formatRelativeTime(session.updated_at)}
                    </p>
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    disabled={revokingId === session.id}
                    onClick={() => handleRevokeSession(session.id)}
                    className="h-7 px-2.5 text-xs text-destructive hover:text-destructive shrink-0 self-end sm:self-center gap-1"
                  >
                    <LogOut className="h-3 w-3" />
                    {revokingId === session.id ? 'Revoking...' : 'Revoke'}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* TOTP Multi-Factor Authentication Reference Card */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-emerald-500" />
            Multi-Factor Authentication (TOTP &amp; Backup Codes)
          </CardTitle>
          <CardDescription>
            RFC 6238 Authenticator App MFA with encrypted secrets, 8 single-use recovery codes, and replay protection is active for all app users.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2 text-xs">
            {[
              { ep: 'POST /auth/mfa/enroll', desc: 'Generate Base32 secret & otpauth:// QR URI' },
              { ep: 'POST /auth/mfa/verify', desc: 'Verify first 6-digit code & return backup codes' },
              { ep: 'POST /auth/mfa/challenge', desc: 'Exchange mfa_token + TOTP code for session JWT' },
              { ep: 'DELETE /auth/sessions/:id', desc: 'End-user self-service session revocation' },
            ].map((item) => (
              <div key={item.ep} className="rounded-md border border-border p-2.5 bg-muted/20">
                <div className="flex items-center gap-1.5 font-mono font-semibold text-primary">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                  <span>{item.ep}</span>
                </div>
                <p className="text-muted-foreground mt-1">{item.desc}</p>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

'use client';

import * as React from 'react';
import {
  Key,
  Mail,
  Shield,
  Settings2,
  Copy,
  CheckCircle2,
  ExternalLink,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import api from '@/lib/api';

export interface AuthProviderItem {
  provider: string;
  label: string;
  category: 'core' | 'passwordless' | 'oauth';
  enabled: boolean;
  configured: boolean;
  client_id: string | null;
  has_client_secret: boolean;
  scopes: string[];
  redirect_url: string | null;
  callback_url: string | null;
  updated_at: string | null;
}

export function ProvidersTab({ slug }: { slug: string }) {
  const [providers, setProviders] = React.useState<AuthProviderItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [toggling, setToggling] = React.useState<string | null>(null);
  const [copiedId, setCopiedId] = React.useState<string | null>(null);

  // Configure Modal State
  const [editing, setEditing] = React.useState<AuthProviderItem | null>(null);
  const [formEnabled, setFormEnabled] = React.useState(true);
  const [formClientId, setFormClientId] = React.useState('');
  const [formClientSecret, setFormClientSecret] = React.useState('');
  const [formScopes, setFormScopes] = React.useState('');
  const [formRedirectUrl, setFormRedirectUrl] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [modalError, setModalError] = React.useState<string | null>(null);

  const fetchProviders = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await api.get<AuthProviderItem[]>(`/api/v1/projects/${slug}/auth/admin/providers`);
    if (!res.success) {
      setError(res.error?.message ?? 'Failed to load authentication providers');
    } else {
      setProviders(Array.isArray(res.data) ? res.data : []);
    }
    setLoading(false);
  }, [slug]);

  React.useEffect(() => {
    fetchProviders();
  }, [fetchProviders]);

  function openConfigModal(item: AuthProviderItem) {
    setEditing(item);
    setFormEnabled(item.category === 'oauth' ? (item.configured ? item.enabled : true) : item.enabled);
    setFormClientId(item.client_id ?? '');
    setFormClientSecret('');
    setFormScopes((item.scopes ?? []).join(', '));
    setFormRedirectUrl(item.redirect_url ?? '');
    setModalError(null);
  }

  async function handleQuickToggle(item: AuthProviderItem, nextEnabled: boolean) {
    if (item.category === 'core') return;
    if (item.category === 'oauth' && nextEnabled && !item.configured) {
      openConfigModal({ ...item, enabled: true });
      return;
    }

    setToggling(item.provider);
    setError(null);
    const res = await api.put<AuthProviderItem>(
      `/api/v1/projects/${slug}/auth/admin/providers/${item.provider}`,
      { enabled: nextEnabled },
    );
    if (!res.success || !res.data) {
      setError(res.error?.message ?? `Failed to update ${item.label}`);
    } else {
      setProviders((prev) =>
        prev.map((p) => (p.provider === item.provider ? res.data! : p)),
      );
    }
    setToggling(null);
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    setModalError(null);

    const payload: Record<string, unknown> = {
      enabled: formEnabled,
      redirect_url: formRedirectUrl.trim(),
    };

    if (editing.category === 'oauth') {
      payload.client_id = formClientId.trim();
      if (formClientSecret.trim()) {
        payload.client_secret = formClientSecret.trim();
      }
      payload.scopes = formScopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }

    const res = await api.put<AuthProviderItem>(
      `/api/v1/projects/${slug}/auth/admin/providers/${editing.provider}`,
      payload,
    );

    if (!res.success || !res.data) {
      setModalError(res.error?.message ?? 'Failed to save provider configuration');
      setSaving(false);
      return;
    }

    setProviders((prev) =>
      prev.map((p) => (p.provider === editing.provider ? res.data! : p)),
    );
    setSaving(false);
    setEditing(null);
  }

  async function copyText(text: string, label: string) {
    await navigator.clipboard.writeText(text);
    setCopiedId(label);
    setTimeout(() => setCopiedId(null), 2000);
  }

  function renderIcon(item: AuthProviderItem) {
    if (item.provider === 'magic_link') return Mail;
    if (item.category === 'oauth') return Shield;
    return Key;
  }

  if (loading) {
    return <LoadingSkeleton className="h-64 rounded-lg" />;
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-3 text-xs bg-destructive/10 text-destructive rounded-md">{error}</div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Authentication Providers</CardTitle>
          <CardDescription>
            Configure passwordless Magic Link / Email OTP and per-project OAuth providers (Google, GitHub, Discord).
            Client secrets are encrypted at rest with AES-256-GCM.
          </CardDescription>
        </CardHeader>
        <CardContent className="divide-y divide-border">
          {providers.map((item) => {
            const Icon = renderIcon(item);
            return (
              <div
                key={item.provider}
                className="flex flex-col sm:flex-row sm:items-center justify-between py-3.5 first:pt-0 last:pb-0 gap-3"
              >
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-md bg-muted mt-0.5">
                    <Icon className="h-4 w-4 text-muted-foreground" />
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium">{item.label}</span>
                      <Badge variant={item.enabled ? 'default' : 'secondary'} className="text-xs">
                        {item.enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                      {item.category === 'oauth' && item.configured && (
                        <Badge variant="outline" className="text-xs text-emerald-500 border-emerald-500/30">
                          Credentials saved
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {item.provider === 'email_password' &&
                        'Standard Argon2id email and password registration & login.'}
                      {item.provider === 'magic_link' &&
                        'Send passwordless 15-minute sign-in links & 6-digit OTP codes via email.'}
                      {item.category === 'oauth' &&
                        (item.client_id
                          ? `Client ID: ${item.client_id}`
                          : 'Configure your OAuth Client ID & Secret to enable one-click login.')}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-center">
                  {item.category !== 'core' && (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openConfigModal(item)}
                        className="h-8 text-xs gap-1.5"
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                        Configure
                      </Button>
                      <Switch
                        checked={item.enabled}
                        disabled={toggling === item.provider}
                        onCheckedChange={(checked) => handleQuickToggle(item, checked)}
                      />
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Usage Snippet Card */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Passwordless &amp; OAuth SDK Examples</CardTitle>
          <CardDescription className="text-xs">
            Invoke Magic Link OTP or OAuth login flows directly from <code className="font-mono">@skynode/sdk</code>.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <pre className="bg-muted rounded-md p-3 text-xs font-mono overflow-x-auto whitespace-pre-wrap">
{`// Passwordless Magic Link / 6-digit Email OTP
await skynode.auth.signInWithOtp({ email: 'user@example.com' });
await skynode.auth.verifyOtp({ email: 'user@example.com', otp: '482910' });

// Redirect user to Google / GitHub / Discord OAuth
const oauthUrl = skynode.auth.getOAuthUrl('google', {
  redirect_to: window.location.origin + '/auth/callback',
});`}
          </pre>
        </CardContent>
      </Card>

      {/* Provider Configuration Dialog */}
      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Configure {editing?.label}</DialogTitle>
            <DialogDescription>
              {editing?.category === 'oauth'
                ? `Register the callback URL below in your ${editing.label} developer console.`
                : 'Control passwordless redirect behavior for this project.'}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveConfig} className="space-y-4 py-1">
            {modalError && (
              <div className="p-2.5 text-xs bg-destructive/10 text-destructive rounded-md">
                {modalError}
              </div>
            )}

            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2.5">
              <div>
                <p className="text-sm font-medium">Enable {editing?.label}</p>
                <p className="text-xs text-muted-foreground">Allow users to authenticate with this provider</p>
              </div>
              <Switch checked={formEnabled} onCheckedChange={setFormEnabled} />
            </div>

            {editing?.callback_url && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium flex items-center gap-1.5">
                  Authorized Callback / Redirect URI
                  <ExternalLink className="h-3 w-3 text-muted-foreground" />
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    value={editing.callback_url}
                    readOnly
                    className="font-mono text-xs bg-muted/40"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    onClick={() => copyText(editing.callback_url!, 'callback')}
                    title="Copy callback URL"
                  >
                    {copiedId === 'callback' ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                  </Button>
                </div>
              </div>
            )}

            {editing?.category === 'oauth' && (
              <>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Client ID</label>
                  <Input
                    value={formClientId}
                    onChange={(e) => setFormClientId(e.target.value)}
                    placeholder={`Enter your ${editing.label} Client ID`}
                    required={formEnabled}
                    className="font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Client Secret</label>
                  <Input
                    type="password"
                    value={formClientSecret}
                    onChange={(e) => setFormClientSecret(e.target.value)}
                    placeholder={
                      editing.has_client_secret
                        ? 'Leave blank to keep existing encrypted secret'
                        : `Enter your ${editing.label} Client Secret`
                    }
                    required={formEnabled && !editing.has_client_secret}
                    className="font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium">OAuth Scopes (comma-separated)</label>
                  <Input
                    value={formScopes}
                    onChange={(e) => setFormScopes(e.target.value)}
                    placeholder="openid, email, profile"
                    className="font-mono text-xs"
                  />
                </div>
              </>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-medium">Default Post-Login App Redirect URL (optional)</label>
              <Input
                value={formRedirectUrl}
                onChange={(e) => setFormRedirectUrl(e.target.value)}
                placeholder="https://yourapp.com/auth/callback"
                className="font-mono text-xs"
              />
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setEditing(null)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving...' : 'Save configuration'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

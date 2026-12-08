import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generatePkcePair,
  hashScryptPassword,
  signShortLivedState,
  signWebSessionToken,
  verifyScryptPassword,
  verifyShortLivedState,
  verifyWebSessionToken,
} from '../../src/account/password.js';
import {
  getActiveAccountContext,
  runWithAccountContext,
} from '../../src/account/requestContext.js';
import { runWithRequestConfig } from '../../src/cloud/requestConfig.js';
import {
  getAccountQuotaDefaults,
  getLinuxDoOAuthConfig,
  getResendEmailConfig,
} from '../../src/config.js';

test('Task 1: getAccountQuotaDefaults returns maxProjects=5, maxApiTokens=5, queryCredits=1000 by default', () => {
  const defaults = getAccountQuotaDefaults();
  assert.equal(defaults.maxProjects, 5);
  assert.equal(defaults.maxApiTokens, 5);
  assert.equal(defaults.queryCredits, 1000);

  const overridden = runWithRequestConfig(
    {
      ACE_DEFAULT_MAX_PROJECTS: '8',
      ACE_DEFAULT_MAX_API_TOKENS: '10',
      ACE_DEFAULT_QUERY_CREDITS: '-1',
    },
    () => getAccountQuotaDefaults(),
  );
  assert.equal(overridden.maxProjects, 8);
  assert.equal(overridden.maxApiTokens, 10);
  assert.equal(overridden.queryCredits, -1);
});

test('Task 1: getLinuxDoOAuthConfig and getResendEmailConfig parse environment cleanly', () => {
  const unset = runWithRequestConfig(
    { LINUXDO_CLIENT_ID: '', LINUXDO_CLIENT_SECRET: '' },
    () => getLinuxDoOAuthConfig(),
  );
  assert.equal(unset, null);

  const configured = runWithRequestConfig(
    {
      LINUXDO_CLIENT_ID: 'ld_client_123',
      LINUXDO_CLIENT_SECRET: 'ld_secret_456',
      LINUXDO_REDIRECT_URI: 'https://ace.example.com/api/auth/linuxdo/callback',
    },
    () => getLinuxDoOAuthConfig(),
  );
  assert.ok(configured);
  assert.equal(configured.clientId, 'ld_client_123');
  assert.equal(configured.clientSecret, 'ld_secret_456');
  assert.equal(configured.authorizeUrl, 'https://connect.linux.do/oauth2/authorize');
  assert.equal(configured.tokenUrl, 'https://connect.linux.do/oauth2/token');
  assert.equal(configured.userInfoUrl, 'https://connect.linux.do/api/user');

  const resend = runWithRequestConfig(
    {
      RESEND_API_KEY: 're_test_key',
      ACE_EMAIL_FROM: 'ACE <noreply@example.com>',
    },
    () => getResendEmailConfig(),
  );
  assert.ok(resend);
  assert.equal(resend.apiKey, 're_test_key');
  assert.equal(resend.from, 'ACE <noreply@example.com>');
});

test('Task 1: scrypt password hashing and constant-time verification', async () => {
  const hash = await hashScryptPassword('CorrectHorseBatteryStaple!99');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyScryptPassword('CorrectHorseBatteryStaple!99', hash), true);
  assert.equal(await verifyScryptPassword('WrongPassword!99', hash), false);
  assert.equal(await verifyScryptPassword('CorrectHorseBatteryStaple!99', 'malformed'), false);
});

test('Task 1: web session HMAC signing, expiry, tampering, and sessionVersion invalidation', () => {
  const secret = 'unit-test-session-secret-32-chars!!';
  const token = signWebSessionToken(
    {
      accountId: 'acc_01',
      sessionVersion: 2,
      expiresAt: Date.now() + 60_000,
    },
    secret,
  );
  const verified = verifyWebSessionToken(token, secret);
  assert.ok(verified);
  assert.equal(verified.accountId, 'acc_01');
  assert.equal(verified.sessionVersion, 2);

  // Tampered payload with original signature
  const [, , origSig] = token.split('.');
  const forgedPayload = Buffer.from(
    JSON.stringify({ v: 1, aid: 'acc_02', sv: 2, exp: Date.now() + 60_000 }),
    'utf8',
  ).toString('base64url');
  const tampered = `v1.${forgedPayload}.${origSig}`;
  assert.equal(verifyWebSessionToken(tampered, secret), null);

  // Wrong secret
  assert.equal(verifyWebSessionToken(token, 'different-secret'), null);

  // Expired token
  const expired = signWebSessionToken(
    {
      accountId: 'acc_01',
      sessionVersion: 2,
      expiresAt: Date.now() - 1000,
    },
    secret,
  );
  assert.equal(verifyWebSessionToken(expired, secret), null);
});

test('Task 1: short-lived OAuth state + PKCE S256 and AsyncLocalStorage account context', () => {
  const secret = 'oauth-state-secret';
  const pkce = generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.ok(pkce.codeChallenge.length >= 43);
  assert.notEqual(pkce.codeVerifier, pkce.codeChallenge);

  const stateToken = signShortLivedState(
    {
      nonce: 'n_123',
      codeVerifier: pkce.codeVerifier,
      inviteCode: 'ACE-TEST-CODE',
      exp: Date.now() + 60_000,
    },
    secret,
  );
  const decoded = verifyShortLivedState<{
    nonce: string;
    codeVerifier: string;
    inviteCode?: string;
    exp: number;
  }>(stateToken, secret);
  assert.ok(decoded);
  assert.equal(decoded.nonce, 'n_123');
  assert.equal(decoded.inviteCode, 'ACE-TEST-CODE');

  assert.equal(getActiveAccountContext(), undefined);
  const inside = runWithAccountContext(
    { accountId: 'acc_ctx_1', role: 'user', isByok: true, isBootstrap: false },
    () => getActiveAccountContext(),
  );
  assert.deepEqual(inside, {
    accountId: 'acc_ctx_1',
    role: 'user',
    isByok: true,
    isBootstrap: false,
  });
});

test('Task 2: LocalAccountStore manages settings, accounts (default maxProjects=5), projects, tokens, and SupabaseAccountStore parity', async () => {
  const { createLocalAccountStore, SupabaseAccountStore } = await import(
    '../../src/account/storage.js'
  );
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-acct-store-'));
  try {
    const store = createLocalAccountStore(tmpDir);
    const settings = await store.getSystemSettings();
    assert.equal(settings.defaultMaxProjects, 5);
    assert.equal(settings.defaultMaxApiTokens, 5);
    assert.equal(settings.defaultQueryCredits, 1000);
    assert.equal(settings.inviteRequired, false);

    const updatedSettings = await store.updateSystemSettings({
      inviteRequired: true,
      defaultMaxProjects: 6,
    });
    assert.equal(updatedSettings.inviteRequired, true);
    assert.equal(updatedSettings.defaultMaxProjects, 6);
    await store.updateSystemSettings({ inviteRequired: false, defaultMaxProjects: 5 });

    // Create Email account -> gets default 5 projects
    const emailUser = await store.createAccount({
      email: 'Alice@Example.com',
      passwordHash: 'scrypt$test',
    });
    assert.equal(emailUser.email, 'alice@example.com');
    assert.equal(emailUser.maxProjects, 5);
    assert.equal(emailUser.maxApiTokens, 5);
    assert.equal(emailUser.queryCredits, 1000);
    assert.equal(emailUser.sessionVersion, 1);

    // Duplicate email rejected
    await assert.rejects(
      () => store.createAccount({ email: 'alice@example.com', passwordHash: 'x' }),
      /EMAIL_ALREADY_EXISTS/,
    );

    // Create Linux.do-only account (email = null)
    const ldUser = await store.createAccount({
      linuxdoId: '998877',
      linuxdoUsername: 'tux_dev',
      linuxdoName: 'Tux Developer',
      linuxdoTrustLevel: 3,
    });
    assert.equal(ldUser.email, null);
    assert.equal(ldUser.linuxdoId, '998877');
    assert.equal(ldUser.linuxdoTrustLevel, 3);
    assert.equal(ldUser.maxProjects, 5);

    const fetchedLd = await store.getAccountByLinuxDoId('998877');
    assert.equal(fetchedLd?.id, ldUser.id);

    // Admin quota update & sessionVersion bump on disable
    const patched = await store.updateAccount(emailUser.id, {
      maxProjects: 12,
      maxApiTokens: 8,
      queryCredits: 5000,
      bumpSessionVersion: true,
    });
    assert.equal(patched?.maxProjects, 12);
    assert.equal(patched?.maxApiTokens, 8);
    assert.equal(patched?.queryCredits, 5000);
    assert.equal(patched?.sessionVersion, 2);

    // Verify SupabaseAccountStore constructs cleanly with SupabaseClient
    const { SupabaseClient } = await import('../../src/cloud/supabase/supabaseClient.js');
    const sbStore = new SupabaseAccountStore(
      new SupabaseClient({ url: 'https://example.supabase.co', key: 'sb_test_key' }),
    );
    assert.ok(sbStore);
    store.close?.();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 3: Linux.do CDK batch generator, 1-per-line .txt exporter, TL rules, anti-farming, and race protection', async () => {
  const { createLocalAccountStore } = await import('../../src/account/storage.js');
  const {
    exportCdkBatch,
    generateCdkBatch,
    redeemCdkForAccount,
    registerAccountWithOptionalInvite,
  } = await import('../../src/account/cdkService.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-cdk-svc-'));
  try {
    const store = createLocalAccountStore(tmpDir);
    const batch = await generateCdkBatch(store, {
      batchName: 'Linux.do TL2 Drop',
      count: 5,
      grantProjects: 3,
      grantApiTokens: 2,
      grantCredits: 2000,
      requireLinuxdo: true,
      minTrustLevel: 2,
      onePerBatchPerUser: true,
    });
    assert.equal(batch.codes.length, 5);
    for (const c of batch.codes) {
      assert.match(c, /^ACE-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    }

    // Export 1-per-line .txt for cdk.linux.do Batch Import
    const txt = await exportCdkBatch(store, batch.batchId, 'txt');
    const txtLines = txt.trim().split('\n');
    assert.equal(txtLines.length, 5);

    // Email-only user rejected when requireLinuxdo=true
    const emailOnly = await store.createAccount({ email: 'plain@example.com' });
    const deniedNoLd = await redeemCdkForAccount(store, emailOnly.id, batch.codes[0]);
    assert.equal(deniedNoLd.ok, false);
    assert.equal(deniedNoLd.reason, 'CDK_REQUIRES_LINUXDO');

    // Linux.do TL1 user rejected on minTrustLevel=2
    const tl1User = await store.createAccount({
      linuxdoId: 'ld_101',
      linuxdoUsername: 'newbie',
      linuxdoTrustLevel: 1,
    });
    const deniedTl = await redeemCdkForAccount(store, tl1User.id, batch.codes[0]);
    assert.equal(deniedTl.ok, false);
    assert.equal(deniedTl.reason, 'CDK_TRUST_LEVEL_TOO_LOW');

    // Linux.do TL2 user succeeds -> maxProjects 5 + 3 = 8, maxApiTokens 5 + 2 = 7, credits 1000 + 2000 = 3000
    const tl2User = await store.createAccount({
      linuxdoId: 'ld_202',
      linuxdoUsername: 'senior_tux',
      linuxdoTrustLevel: 2,
    });
    const okRedeem = await redeemCdkForAccount(store, tl2User.id, batch.codes[0]);
    assert.equal(okRedeem.ok, true);
    assert.equal(okRedeem.updatedAccount?.maxProjects, 8);
    assert.equal(okRedeem.updatedAccount?.maxApiTokens, 7);
    assert.equal(okRedeem.updatedAccount?.queryCredits, 3000);

    // Export skips already-used code -> 4 unused codes left
    const txtAfter = await exportCdkBatch(store, batch.batchId, 'txt');
    assert.equal(txtAfter.trim().split('\n').length, 4);

    // Anti-farming: same user tries a 2nd unused code from the same batch -> blocked!
    const farmAttempt = await redeemCdkForAccount(store, tl2User.id, batch.codes[1]);
    assert.equal(farmAttempt.ok, false);
    assert.equal(farmAttempt.reason, 'CDK_BATCH_ALREADY_CLAIMED');

    // Concurrent race on single-use code: only 1 of 2 distinct TL3 users succeeds
    const raceUserA = await store.createAccount({ linuxdoId: 'ld_301', linuxdoTrustLevel: 3 });
    const raceUserB = await store.createAccount({ linuxdoId: 'ld_302', linuxdoTrustLevel: 3 });
    const [rA, rB] = await Promise.all([
      redeemCdkForAccount(store, raceUserA.id, batch.codes[1]),
      redeemCdkForAccount(store, raceUserB.id, batch.codes[1]),
    ]);
    assert.equal(Number(rA.ok) + Number(rB.ok), 1);

    // Invite-required registration mode stacks bonus on top of default 5 projects
    await store.updateSystemSettings({ inviteRequired: true });
    await assert.rejects(
      () =>
        registerAccountWithOptionalInvite(store, {
          email: 'blocked@example.com',
          passwordHash: 'scrypt$x',
        }),
      /INVITE_CODE_REQUIRED/,
    );

    const openInviteBatch = await generateCdkBatch(store, {
      batchName: 'General Invite',
      count: 2,
      codeType: 'both',
      grantProjects: 2,
      grantApiTokens: 1,
      grantCredits: 500,
      requireLinuxdo: false,
    });
    const invitedUser = await registerAccountWithOptionalInvite(store, {
      email: 'invited@example.com',
      passwordHash: 'scrypt$x',
      inviteCode: openInviteBatch.codes[0],
    });
    assert.equal(invitedUser.maxProjects, 7); // 5 default + 2 grant
    assert.equal(invitedUser.maxApiTokens, 6); // 5 default + 1 grant
    assert.equal(invitedUser.queryCredits, 1500); // 1000 default + 500 grant
    assert.equal(invitedUser.invitedByCode, openInviteBatch.codes[0]);

    store.close?.();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 4: Linux.do Connect OAuth2 (PKCE, silenced guard, account binding, pending invite) and Email OTP', async () => {
  const { createLocalAccountStore } = await import('../../src/account/storage.js');
  const { generateCdkBatch } = await import('../../src/account/cdkService.js');
  const {
    buildLinuxDoAuthorizationStart,
    completePendingLinuxDoRegistration,
    exchangeLinuxDoCodeAndFetchUser,
    processLinuxDoAuthenticatedProfile,
  } = await import('../../src/account/linuxdoOAuth.js');
  const { issueEmailVerificationOtp, verifyEmailOtpCode } = await import(
    '../../src/account/emailVerification.js'
  );
  const { setPinnedFetchTransportForTests } = await import('../../src/security/pinnedFetch.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-oauth-otp-'));
  const secret = 'oauth-otp-test-secret';
  try {
    const store = createLocalAccountStore(tmpDir);
    const oauthCfg = {
      clientId: 'ld_cid',
      clientSecret: 'ld_csec',
      redirectUri: 'https://ace.example.com/api/auth/linuxdo/callback',
      authorizeUrl: 'https://connect.linux.do/oauth2/authorize',
      tokenUrl: 'https://connect.linux.do/oauth2/token',
      userInfoUrl: 'https://connect.linux.do/api/user',
    };

    const started = buildLinuxDoAuthorizationStart({
      config: oauthCfg,
      redirectUri: oauthCfg.redirectUri,
      sessionSecret: secret,
    });
    assert.ok(started.authorizationUrl.startsWith('https://connect.linux.do/oauth2/authorize?'));
    assert.ok(!started.authorizationUrl.includes('code_challenge_method='));
    assert.ok(started.stateCookieValue.startsWith('st1.'));

    const pkceStarted = buildLinuxDoAuthorizationStart({
      config: { ...oauthCfg, usePkce: true },
      redirectUri: oauthCfg.redirectUri,
      sessionSecret: secret,
    });
    assert.ok(pkceStarted.authorizationUrl.includes('code_challenge_method=S256'));

    // Mock connect.linux.do token + userinfo endpoints
    let nextProfile: Record<string, unknown> = {
      id: 424242,
      username: 'linuxdo_hacker',
      name: 'LinuxDo Hacker',
      avatar_template: '/user_avatar/linux.do/linuxdo_hacker/{size}/123.png',
      active: true,
      trust_level: 3,
      silenced: false,
    };
    let sentResendBodies: unknown[] = [];

    setPinnedFetchTransportForTests(async (input, init) => {
      const url = String(input);
      if (url === 'https://connect.linux.do/oauth2/token') {
        assert.equal(init?.method, 'POST');
        return new Response(JSON.stringify({ access_token: 'ld_at_999', token_type: 'Bearer' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://connect.linux.do/api/user') {
        return new Response(JSON.stringify(nextProfile), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://api.resend.com/emails') {
        sentResendBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ id: 'email_01' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const profile = await exchangeLinuxDoCodeAndFetchUser({
      config: oauthCfg,
      code: 'auth_code_xyz',
      redirectUri: oauthCfg.redirectUri,
      codeVerifier: started.codeVerifier,
    });
    assert.equal(profile.linuxdoId, '424242');
    assert.equal(profile.trustLevel, 3);
    assert.equal(
      profile.avatarUrl,
      'https://linux.do/user_avatar/linux.do/linuxdo_hacker/120/123.png',
    );

    // Silenced user rejected
    await assert.rejects(
      () =>
        processLinuxDoAuthenticatedProfile({
          store,
          profile: { ...profile, silenced: true },
          sessionSecret: secret,
        }),
      /LINUXDO_ACCOUNT_RESTRICTED/,
    );

    // New Linux.do user created with default 5 projects
    const createdOutcome = await processLinuxDoAuthenticatedProfile({
      store,
      profile,
      sessionSecret: secret,
    });
    assert.equal(createdOutcome.kind, 'authenticated');
    if (createdOutcome.kind === 'authenticated') {
      assert.equal(createdOutcome.account.maxProjects, 5);
      assert.equal(createdOutcome.account.linuxdoTrustLevel, 3);
    }

    // Bind another Linux.do profile onto an existing Email account
    const emailAcct = await store.createAccount({ email: 'bindme@example.com' });
    const boundOutcome = await processLinuxDoAuthenticatedProfile({
      store,
      profile: { ...profile, linuxdoId: '777888', username: 'bound_tux', trustLevel: 2 },
      bindAccountId: emailAcct.id,
      sessionSecret: secret,
    });
    assert.equal(boundOutcome.kind, 'authenticated');
    if (boundOutcome.kind === 'authenticated') {
      assert.equal(boundOutcome.account.id, emailAcct.id);
      assert.equal(boundOutcome.account.linuxdoId, '777888');
    }

    // Invite-required mode returns pending_invite token and completes once CDK provided
    await store.updateSystemSettings({ inviteRequired: true });
    const pendingOutcome = await processLinuxDoAuthenticatedProfile({
      store,
      profile: { ...profile, linuxdoId: '555666', username: 'invited_tux', trustLevel: 2 },
      sessionSecret: secret,
    });
    assert.equal(pendingOutcome.kind, 'pending_invite');
    const cdkBatch = await generateCdkBatch(store, {
      batchName: 'LinuxDo Gate',
      count: 1,
      grantProjects: 4,
      requireLinuxdo: true,
      minTrustLevel: 2,
    });
    if (pendingOutcome.kind === 'pending_invite') {
      const completed = await completePendingLinuxDoRegistration({
        store,
        pendingToken: pendingOutcome.pendingToken,
        inviteCode: cdkBatch.codes[0],
        sessionSecret: secret,
      });
      assert.equal(completed.linuxdoId, '555666');
      assert.equal(completed.maxProjects, 9); // 5 default + 4 CDK bonus
    }

    // Email OTP verification via Resend
    const issuedOtp = await issueEmailVerificationOtp(store, 'bindme@example.com', {
      resendConfig: {
        apiKey: 're_test',
        from: 'ACE <noreply@example.com>',
        apiUrl: 'https://api.resend.com/emails',
      },
    });
    assert.equal(sentResendBodies.length, 1);
    assert.equal(await verifyEmailOtpCode(store, 'bindme@example.com', '000000'), false);
    assert.equal(await verifyEmailOtpCode(store, 'bindme@example.com', issuedOtp.code), true);
    const verifiedAcct = await store.getAccountById(emailAcct.id);
    assert.equal(verifiedAcct?.emailVerified, true);

    store.close?.();
  } finally {
    setPinnedFetchTransportForTests(undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 5: QuotaGuard enforces 5-project cap, tenant isolation, API token cap, and query credits (with BYOK exemption)', async () => {
  const { __setAccountStoreForTest, createLocalAccountStore } = await import(
    '../../src/account/storage.js'
  );
  const {
    QuotaExceededError,
    consumeQueryCreditIfRequired,
    ensureProjectSlotAndResolveStorageId,
    issueAccountApiToken,
    resolveBearerIdentityAsync,
  } = await import('../../src/account/quotaGuard.js');
  const tokensHandler = (await import('../../api/tokens.js')).default;
  const searchHandler = (await import('../../api/search.js')).default;
  const { EventEmitter } = await import('node:events');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-quota-guard-'));
  const { setPinnedFetchTransportForTests } = await import('../../src/security/pinnedFetch.js');
  const store = createLocalAccountStore(tmpDir);
  const prevRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  setPinnedFetchTransportForTests(async (input) => {
    const url = String(input);
    if (url.startsWith('https://redis.test/eval/')) {
      return new Response(JSON.stringify({ result: [1, 60] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  });
  try {
    __setAccountStoreForTest(store);

    const userA = await store.createAccount({ email: 'usera@example.com' });
    const userB = await store.createAccount({ email: 'userb@example.com' });
    assert.equal(userA.maxProjects, 5);
    assert.equal(userA.maxApiTokens, 5);

    // 1) API Token quota: 5 succeed, 6th blocked with TOKEN_QUOTA_EXCEEDED
    const createdTokens: Array<{ id: string; token: string }> = [];
    for (let i = 1; i <= 5; i++) {
      const t = await issueAccountApiToken(store, {
        accountId: userA.id,
        description: `key-${i}`,
      });
      createdTokens.push(t);
    }
    await assert.rejects(
      () => issueAccountApiToken(store, { accountId: userA.id, description: 'key-6' }),
      (err: unknown) =>
        err instanceof QuotaExceededError &&
        err.code === 'TOKEN_QUOTA_EXCEEDED' &&
        err.statusCode === 403,
    );

    // Verify Bearer token resolves to userA, and /api/tokens enforces cap via HTTP too
    const resolved = await resolveBearerIdentityAsync(`Bearer ${createdTokens[0].token}`, store);
    assert.ok(resolved);
    assert.equal(resolved.userId, userA.id);
    assert.equal(resolved.isBootstrap, false);

    const makeHttpPair = (
      method: string,
      url: string,
      headers: Record<string, string>,
      body?: unknown,
    ) => {
      const req = new EventEmitter() as any;
      req.method = method;
      req.url = url;
      req.headers = { host: 'localhost', ...headers };
      req.body = body;
      let raw = '';
      const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader(k: string, v: string) {
          this.headers[k.toLowerCase()] = v;
        },
        end(chunk?: string) {
          raw += chunk || '';
        },
        get json() {
          return raw ? JSON.parse(raw) : null;
        },
      };
      return { req, res };
    };

    const sixthViaHttp = makeHttpPair(
      'POST',
      '/api/tokens',
      { authorization: `Bearer ${createdTokens[0].token}` },
      { description: 'sixth' },
    );
    await runWithRequestConfig(
      { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test-token' },
      () => tokensHandler(sixthViaHttp.req, sixthViaHttp.res),
    );
    assert.equal(sixthViaHttp.res.statusCode, 403);
    assert.equal(sixthViaHttp.res.json.error, 'TOKEN_QUOTA_EXCEEDED');

    // 2) Project quota (default 5) + multi-tenant storageProjectId isolation
    for (let i = 1; i <= 5; i++) {
      const storageId = await ensureProjectSlotAndResolveStorageId(store, {
        accountId: userA.id,
        projectSlug: `proj-${i}`,
        cloudNamespace: true,
      });
      assert.equal(storageId, `acct_${userA.id}::proj-${i}`);
    }
    // Re-using an existing project among the 5 is allowed
    const reused = await ensureProjectSlotAndResolveStorageId(store, {
      accountId: userA.id,
      projectSlug: 'proj-3',
      cloudNamespace: true,
    });
    assert.equal(reused, `acct_${userA.id}::proj-3`);

    // 6th distinct project blocked with PROJECT_QUOTA_EXCEEDED
    await assert.rejects(
      () =>
        ensureProjectSlotAndResolveStorageId(store, {
          accountId: userA.id,
          projectSlug: 'proj-6',
          cloudNamespace: true,
        }),
      (err: unknown) =>
        err instanceof QuotaExceededError &&
        err.code === 'PROJECT_QUOTA_EXCEEDED' &&
        err.statusCode === 403,
    );

    // Tenant isolation: userB using the same slug "proj-1" gets isolated namespace
    const userBStorage = await ensureProjectSlotAndResolveStorageId(store, {
      accountId: userB.id,
      projectSlug: 'proj-1',
      cloudNamespace: true,
    });
    assert.equal(userBStorage, `acct_${userB.id}::proj-1`);
    assert.notEqual(userBStorage, `acct_${userA.id}::proj-1`);

    // Deleting 1 project frees slot -> proj-6 now succeeds!
    await store.deleteAccountProject(userA.id, 'proj-5');
    const nowAllowed = await ensureProjectSlotAndResolveStorageId(store, {
      accountId: userA.id,
      projectSlug: 'proj-6',
      cloudNamespace: true,
    });
    assert.equal(nowAllowed, `acct_${userA.id}::proj-6`);

    // 3) Query credits: set userA credits=1, BYOK exempts deduction, normal consumes 1, next blocked
    await store.updateAccount(userA.id, { queryCredits: 1 });
    const byokRemain = await consumeQueryCreditIfRequired(store, userA.id, { isByok: true });
    assert.equal(byokRemain.remainingCredits, 1);

    const normalRemain = await consumeQueryCreditIfRequired(store, userA.id, { isByok: false });
    assert.equal(normalRemain.remainingCredits, 0);

    // Next /api/search call without BYOK returns 402 CREDIT_QUOTA_EXCEEDED
    const outOfCredits = makeHttpPair(
      'POST',
      '/api/search',
      { authorization: `Bearer ${createdTokens[0].token}` },
      { query: 'find auth handler', repo_path: 'proj-1' },
    );
    await runWithRequestConfig(
      { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test-token' },
      () => searchHandler(outOfCredits.req, outOfCredits.res),
    );
    assert.equal(outOfCredits.res.statusCode, 402);
    assert.equal(outOfCredits.res.json.error, 'CREDIT_QUOTA_EXCEEDED');

    // Disabled account token immediately fails auth
    await store.updateAccount(userA.id, { status: 'disabled', bumpSessionVersion: true });
    const afterDisable = await resolveBearerIdentityAsync(
      `Bearer ${createdTokens[0].token}`,
      store,
    );
    assert.equal(afterDisable, null);
  } finally {
    if (prevRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevRedisUrl;
    if (prevRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevRedisToken;
    setPinnedFetchTransportForTests(undefined);
    __setAccountStoreForTest(null);
    store.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 6: /api/auth/* and /api/admin/* end-to-end HTTP flows (Email, Admin quota patch, CDK batch export & redeem, CSRF guard)', async () => {
  const { __setAccountStoreForTest, createLocalAccountStore } = await import(
    '../../src/account/storage.js'
  );
  const authHandler = (await import('../../api/auth.js')).default;
  const adminHandler = (await import('../../api/admin.js')).default;
  const { EventEmitter } = await import('node:events');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-http-handlers-'));
  const store = createLocalAccountStore(tmpDir);
  const prevAdminPwd = process.env.ACE_ADMIN_PASSWORD;
  process.env.ACE_ADMIN_PASSWORD = 'super-admin-secret-pw';

  const callApi = async (
    handler: (req: any, res: any) => Promise<void>,
    method: string,
    url: string,
    opts?: {
      headers?: Record<string, string>;
      body?: unknown;
      cookie?: string;
    },
  ) => {
    const req = new EventEmitter() as any;
    req.method = method;
    req.url = url;
    req.headers = {
      host: 'localhost',
      ...(opts?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts?.cookie ? { cookie: opts.cookie } : {}),
      ...(opts?.headers ?? {}),
    };
    req.body = opts?.body;

    let raw = '';
    const setCookies: string[] = [];
    const res: any = {
      statusCode: 200,
      headers: {} as Record<string, string | string[]>,
      setHeader(name: string, value: string | string[]) {
        const lower = name.toLowerCase();
        this.headers[lower] = value;
        if (lower === 'set-cookie') {
          if (Array.isArray(value)) setCookies.push(...value);
          else setCookies.push(value);
        }
      },
      getHeader(name: string) {
        return this.headers[name.toLowerCase()];
      },
      end(chunk?: string) {
        raw += chunk || '';
      },
    };
    await handler(req, res);
    return {
      status: res.statusCode,
      headers: res.headers,
      setCookies,
      text: raw,
      json: raw && String(res.headers['content-type'] || '').includes('json') ? JSON.parse(raw) : null,
    };
  };

  const extractCookiePair = (setCookies: string[], name: string): string => {
    for (const c of setCookies) {
      if (c.startsWith(`${name}=`)) return c.split(';')[0];
    }
    throw new Error(`Cookie ${name} not found in ${JSON.stringify(setCookies)}`);
  };

  try {
    __setAccountStoreForTest(store);

    // 1) Public providers metadata
    const prov = await callApi(authHandler, 'GET', '/api/auth/providers');
    assert.equal(prov.status, 200);
    assert.equal(prov.json.defaults.maxProjects, 5);

    // 2) Register via Email -> receives default 5 projects & session cookie
    const reg = await callApi(authHandler, 'POST', '/api/auth/register', {
      body: { email: 'dev@ace.local', password: 'StrongPassword#2026' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.account.quotas.maxProjects, 5);
    const userCookie = extractCookiePair(reg.setCookies, 'ace_user_session');

    // CSRF guard: state-changing cookie POST without application/json is rejected (415)
    const csrfAttempt = await callApi(authHandler, 'POST', '/api/auth/tokens', {
      cookie: userCookie,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: { description: 'forged' },
    });
    assert.equal(csrfAttempt.status, 415);

    // Legitimate JSON POST creates API key for user
    const newKey = await callApi(authHandler, 'POST', '/api/auth/tokens', {
      cookie: userCookie,
      body: { description: 'Cursor IDE' },
    });
    assert.equal(newKey.status, 201);
    assert.ok(newKey.json.token.startsWith('ace_'));

    // 3) Admin login -> generate CDK batch -> export 1-per-line .txt for cdk.linux.do
    const adminLogin = await callApi(adminHandler, 'POST', '/api/admin/login', {
      body: { password: 'super-admin-secret-pw' },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookiePair(adminLogin.setCookies, 'ace_session');

    const genCdk = await callApi(adminHandler, 'POST', '/api/admin/cdks/generate', {
      cookie: adminCookie,
      body: {
        batchName: 'CDK Drop #1',
        count: 3,
        grantProjects: 5,
        grantApiTokens: 2,
        grantCredits: 3000,
        requireLinuxdo: false,
      },
    });
    assert.equal(genCdk.status, 201);
    assert.equal(genCdk.json.codes.length, 3);

    const exportedTxt = await callApi(
      adminHandler,
      'GET',
      `/api/admin/cdks/export?batchId=${encodeURIComponent(genCdk.json.batchId)}&format=txt`,
      { cookie: adminCookie },
    );
    assert.equal(exportedTxt.status, 200);
    assert.equal(exportedTxt.text.trim().split('\n').length, 3);

    // 4) User redeems CDK -> maxProjects jumps from 5 -> 10!
    const redeemed = await callApi(authHandler, 'POST', '/api/auth/redeem-cdk', {
      cookie: userCookie,
      body: { code: genCdk.json.codes[0] },
    });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.json.account.quotas.maxProjects, 10);
    assert.equal(redeemed.json.account.quotas.maxApiTokens, 7);
    assert.equal(redeemed.json.account.quotas.queryCredits, 4000);

    // 5) Admin allocates custom quota directly on user (maxProjects = 20, queryCredits = -1 unlimited)
    const userId = reg.json.account.id;
    const patchedUser = await callApi(adminHandler, 'PATCH', `/api/admin/users/${userId}`, {
      cookie: adminCookie,
      body: { maxProjects: 20, maxApiTokens: 15, queryCredits: -1 },
    });
    assert.equal(patchedUser.status, 200);
    assert.equal(patchedUser.json.account.quotas.maxProjects, 20);
    assert.equal(patchedUser.json.account.quotas.queryCredits, -1);

    // Verify /api/auth/me reflects updated Admin quota
    const me = await callApi(authHandler, 'GET', '/api/auth/me', { cookie: userCookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.account.quotas.maxProjects, 20);
    assert.equal(me.json.account.quotas.usedApiTokens, 1);
  } finally {
    if (prevAdminPwd === undefined) delete process.env.ACE_ADMIN_PASSWORD;
    else process.env.ACE_ADMIN_PASSWORD = prevAdminPwd;
    __setAccountStoreForTest(null);
    store.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 7: public/index.html integrates Email + Linux.do Auth, CDK redemption, User Quotas, and Admin Dashboard with valid JS syntax', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync('public/index.html', 'utf8');

  // Verify required UI panels and API integrations exist
  for (const requiredMarker of [
    'id="tab-account"',
    'id="tab-admin"',
    'id="tab-btn-account"',
    'id="tab-btn-admin"',
    '/api/auth/register',
    '/api/auth/login',
    '/api/auth/linuxdo/start',
    '/api/auth/linuxdo/complete',
    '/api/auth/redeem-cdk',
    '/api/auth/projects',
    '/api/admin/users/',
    '/api/admin/cdks/generate',
    '/api/admin/cdks/export',
    '/api/admin/settings',
  ]) {
    assert.ok(html.includes(requiredMarker), `public/index.html missing ${requiredMarker}`);
  }

  // Parse all inline <script> blocks to verify zero JS syntax errors
  const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let scriptCount = 0;
  for (const match of html.matchAll(scriptRegex)) {
    scriptCount += 1;
    // eslint-disable-next-line no-new-func
    assert.doesNotThrow(() => new Function(match[1]), `Inline script #${scriptCount} has syntax error`);
  }
  assert.ok(scriptCount >= 2);
});

test('Task 6/8: Express createHttpServerApp mounts /api/auth/* and /api/admin/* cleanly over real HTTP', async () => {
  const { __setAccountStoreForTest, createLocalAccountStore } = await import(
    '../../src/account/storage.js'
  );
  const { createHttpServerApp } = await import('../../src/mcp/httpServer.js');
  const http = await import('node:http');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-express-auth-'));
  const store = createLocalAccountStore(tmpDir);
  __setAccountStoreForTest(store);

  const app = createHttpServerApp('127.0.0.1');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const provRes = await fetch(`${baseUrl}/api/auth/providers`);
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as any;
    assert.equal(provJson.defaults.maxProjects, 5);

    const unauthAdmin = await fetch(`${baseUrl}/api/admin/overview`);
    assert.equal(unauthAdmin.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    __setAccountStoreForTest(null);
    store.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Task 6/8: Graceful degradation when Supabase migration tables (PGRST205) are not yet initialized', async () => {
  const { __setAccountStoreForTest } = await import('../../src/account/storage.js');
  const authHandler = (await import('../../api/auth.js')).default;
  const { EventEmitter } = await import('node:events');

  const unmigratedStore: any = new Proxy(
    {},
    {
      get() {
        return async () => {
          throw new Error(
            "Supabase PostgREST PGRST205: Could not find the table 'public.ace_system_settings' in the schema cache",
          );
        };
      },
    },
  );

  const invoke = async (method: string, url: string, body?: unknown) => {
    const req = new EventEmitter() as any;
    req.method = method;
    req.url = url;
    req.headers = {
      host: 'localhost',
      ...(body ? { 'content-type': 'application/json' } : {}),
    };
    req.body = body;
    let raw = '';
    const res: any = {
      statusCode: 200,
      headers: {},
      setHeader(k: string, v: string) {
        this.headers[k.toLowerCase()] = v;
      },
      getHeader(k: string) {
        return this.headers[k.toLowerCase()];
      },
      end(c?: string) {
        raw += c || '';
      },
    };
    await authHandler(req, res);
    return { status: res.statusCode, json: JSON.parse(raw) };
  };

  try {
    __setAccountStoreForTest(unmigratedStore);
    const prov = await invoke('GET', '/api/auth/providers');
    assert.equal(prov.status, 200);
    assert.equal(prov.json.schemaReady, false);
    assert.equal(prov.json.defaults.maxProjects, 5);

    const reg = await invoke('POST', '/api/auth/register', {
      email: 'a@b.com',
      password: 'Password#1234',
    });
    assert.equal(reg.status, 503);
    assert.equal(reg.json.error, 'ACCOUNT_SCHEMA_NOT_INITIALIZED');
  } finally {
    __setAccountStoreForTest(null);
  }
});









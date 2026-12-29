import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../server/passwordHash';

async function main(): Promise<void> {
  const email = readRequiredEnv('ADMIN_EMAIL').trim().toLowerCase();
  const password = readRequiredEnv('ADMIN_PASSWORD');
  const name = process.env.ADMIN_NAME?.trim() || 'ArchAI Admin';
  const initialCredits = readPositiveIntegerEnv('ADMIN_INITIAL_CREDITS', process.env.DEFAULT_INITIAL_CREDITS || '1000');

  const dataBackend = (process.env.DATA_BACKEND || 'postgres').trim();
  process.env.DATA_BACKEND = dataBackend;
  if (dataBackend !== 'postgres' && dataBackend !== 'supabase' && dataBackend !== 'json') {
    throw new Error(`seed:admin 不支持 DATA_BACKEND=${dataBackend}，请设置为 postgres、supabase 或 json。`);
  }

  const {
    adjustCredits,
    createUserProfile,
    ensureAppDatabase,
    getUserProfileByEmail,
  } = await import('../server/storage');

  await ensureAppDatabase();

  let profile = await getUserProfileByEmail(email);

  if (dataBackend === 'supabase') {
    const { createSupabaseAuthUser, findSupabaseAuthUserByEmail } = await import('../server/supabaseAdmin');
    if (!profile) {
      const authUser = await findSupabaseAuthUserByEmail(email)
        ?? await createSupabaseAuthUser({ email, password, name });
      profile = await createUserProfile({
        id: authUser.id,
        email,
        name,
        role: 'admin',
        status: 'active',
      });
      console.log(`Created Supabase admin profile for ${email}.`);
    } else {
      profile = await createUserProfile({
        id: profile.id,
        email,
        name,
        role: 'admin',
        status: 'active',
      });
      console.log(`Updated existing Supabase admin profile for ${email}.`);
    }
  } else {
    const passwordHash = hashPassword(password);
    const id = profile?.id || `admin_${randomUUID()}`;
    profile = await createUserProfile({
      id,
      email,
      name,
      passwordHash,
      role: 'admin',
      status: 'active',
    });
    console.log(`${profile ? 'Upserted' : 'Created'} standalone (${dataBackend}) admin profile for ${email}.`);
  }

  await adjustCredits({
    userId: profile.id,
    type: 'admin_grant',
    amount: initialCredits,
    reason: 'seed_admin',
    referenceType: 'system',
    referenceId: `seed_admin_${profile.id}`,
  });

  console.log(`Admin seed completed for ${email}. Password was not printed. Credit grant is idempotent.`);
}

function readRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function readPositiveIntegerEnv(name: string, fallback: string): number {
  const value = process.env[name] || fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

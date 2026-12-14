import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { syncUserPlanState } from '@/lib/credits/plan';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const admin = createAdminClient();
  const state = await syncUserPlanState(user.id, admin);

  return Response.json(state);
}

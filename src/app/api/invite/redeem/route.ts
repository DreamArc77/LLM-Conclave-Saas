export async function POST(): Promise<Response> {
  return Response.json({ error: 'Invite program has been discontinued' }, { status: 410 });
}

export async function GET(): Promise<Response> {
  return Response.json({ error: 'Invite program has been discontinued' }, { status: 410 });
}

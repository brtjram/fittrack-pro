import { NextRequest, NextResponse } from 'next/server';
import { handleMcpPost } from '@/lib/mcp/json-rpc';
import { READ_TOOLS } from '@/lib/mcp/read-tools';
import { authenticateReadToken } from '@/lib/services/mcp-read-token-service';

// Read-only MCP server (Streamable HTTP, stateless). See docs/mcp-read-only.md.
//
// Listed in proxy.ts's publicPaths, because an MCP client needs a 401 rather
// than a redirect to the login page. It does its own auth here and accepts only
// "ftread_" tokens: no cookies, app logins or full-access "ftmcp_" tokens.

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  let context;
  try {
    context = await authenticateReadToken(request.headers.get('authorization'));
  } catch (err) {
    console.error('[mcp-read] auth lookup failed:', err);
    return NextResponse.json({ error: 'Temporarily unavailable. Please try again.' }, { status: 503, headers: NO_STORE });
  }
  if (!context) {
    return NextResponse.json(
      { error: 'Missing or invalid token. Create one in the FitTrack app under Profile > AI access.' },
      { status: 401, headers: { ...NO_STORE, 'WWW-Authenticate': 'Bearer realm="fittrack-readonly"' } },
    );
  }

  const { status, body } = await handleMcpPost({
    body: await request.text(),
    protocolVersion: request.headers.get('mcp-protocol-version'),
    tools: READ_TOOLS,
    context,
  });
  return body === null
    ? new NextResponse(null, { status, headers: NO_STORE })
    : NextResponse.json(body, { status, headers: NO_STORE });
}

// No GET (server-sent stream) or DELETE (end session): there are neither, and
// Next.js answers methods a route doesn't export with the 405 MCP expects.

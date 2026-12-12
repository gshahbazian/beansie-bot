# 0014. Keep the HTTP control surface local

Status: Accepted  
Date: 2026-12-08

## Context

Local scripts need to inspect and control sessions, including sending prompts that can run tools. These control routes rely on loopback access and have no account authentication.

## Decision

Bind HTTP only to loopback. Reject non-loopback `Host` values and requests with `Origin` or `Sec-Fetch-Site: cross-site`. Expose session observation as SSE. Keep the CLI bridge behind the same guard and require a turn bearer token there.

## Consequences

Local clients can control and observe sessions even with Discord disabled. Browser-origin requests are blocked. A local process with access to loopback can use the control routes.

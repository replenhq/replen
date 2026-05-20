import { NextRequest } from "next/server";

export function publicUrlFrom(request: NextRequest, pathname: string): URL {
  const forwardedHost = request.headers.get("x-forwarded-host");
  const forwardedProto = request.headers.get("x-forwarded-proto");
  const base = new URL(request.url);
  if (forwardedProto) base.protocol = `${forwardedProto}:`;
  if (forwardedHost) {
    const [hostname, port] = forwardedHost.split(":");
    base.hostname = hostname;
    base.port = port ?? "";
  }
  return new URL(pathname, base);
}

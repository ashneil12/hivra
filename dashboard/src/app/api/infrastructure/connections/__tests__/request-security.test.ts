import { NextRequest } from "next/server";
import {
  isNativeBearerMutationRequest,
  isSameOriginMutationRequest,
} from "../request-security";

function makeReq(headers: Record<string, string>, url = "https://hivra.cloud/api/hivra/agents") {
  return new NextRequest(url, { method: "POST", headers });
}

describe("request-security native bearer and same-origin mutation guard", () => {
  it("allows pure native Bearer requests with no Cookie, Origin, or Sec-Fetch-Site", () => {
    const req = makeReq({
      host: "hivra.cloud",
      authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig",
    });
    expect(isNativeBearerMutationRequest(req)).toBe(true);
    expect(isSameOriginMutationRequest(req)).toBe(true);
  });

  it("denies Bearer requests when a Cookie header is also present", () => {
    const req = makeReq({
      host: "hivra.cloud",
      authorization: "Bearer token_123",
      cookie: "__session=abc",
    });
    expect(isNativeBearerMutationRequest(req)).toBe(false);
    expect(isSameOriginMutationRequest(req)).toBe(false);
  });

  it("denies Bearer requests when cross-site Origin or Sec-Fetch-Site is present", () => {
    const req = makeReq({
      host: "hivra.cloud",
      authorization: "Bearer token_123",
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    expect(isNativeBearerMutationRequest(req)).toBe(false);
    expect(isSameOriginMutationRequest(req)).toBe(false);
  });

  it("denies empty Bearer token", () => {
    const req = makeReq({
      host: "hivra.cloud",
      authorization: "Bearer   ",
    });
    expect(isNativeBearerMutationRequest(req)).toBe(false);
    expect(isSameOriginMutationRequest(req)).toBe(false);
  });

  it("denies cookie-only requests without Origin and Sec-Fetch-Site", () => {
    const req = makeReq({
      host: "hivra.cloud",
      cookie: "__session=abc",
    });
    expect(isSameOriginMutationRequest(req)).toBe(false);
  });

  it("allows browser same-origin requests", () => {
    const req = makeReq({
      host: "hivra.cloud",
      origin: "https://hivra.cloud",
      "sec-fetch-site": "same-origin",
      cookie: "__session=abc",
    });
    expect(isNativeBearerMutationRequest(req)).toBe(false);
    expect(isSameOriginMutationRequest(req)).toBe(true);
  });

  it("denies browser cross-origin requests", () => {
    const req = makeReq({
      host: "hivra.cloud",
      origin: "https://evil.example",
      "sec-fetch-site": "same-origin",
    });
    expect(isSameOriginMutationRequest(req)).toBe(false);
  });
});

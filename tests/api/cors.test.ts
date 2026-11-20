import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";

const app = createApp();
const allowedOrigin = async (origin: string) =>
  (await request(app).options("/api/auth/login").set("Origin", origin).set("Access-Control-Request-Method", "POST"))
    .headers["access-control-allow-origin"];

describe("CORS while developing", () => {
  it("accepts the listed origins and any address on the local network, because the computer's IP changes", async () => {
    expect(await allowedOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    for (const o of ["http://192.168.1.10:3000", "http://192.168.50.7:8081", "http://10.0.0.5:3000", "http://172.20.1.2:3000"])
      expect(await allowedOrigin(o)).toBe(o);
  });

  it("refuses everything else, including names made to look like a local address", async () => {
    for (const o of ["https://evil.example", "http://192.168.1.10.evil.example", "http://172.15.0.1:3000", "http://8.8.8.8:3000"])
      expect(await allowedOrigin(o)).toBeUndefined();
  });
});

"use strict";

const autocannon = require("autocannon");
const bcrypt = require("bcryptjs");
const crypto = require("node:crypto");
const os = require("node:os");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const MONGO_HOST = "127.0.0.1";
const MONGO_PORT = 27019;
const USER_COUNT = 100;
const RECORD_COUNT = 12000;
const PASSWORD = "ZorvynBench!2026";
const JWT_SECRET = crypto.randomBytes(48).toString("hex");
const DATABASE = `zorvyn_bench_${process.pid}_${Date.now()}`;
const MONGO_URI = `mongodb://${MONGO_HOST}:${MONGO_PORT}/${DATABASE}?directConnection=true`;
const checks = [];
const loadResults = [];
let httpServer;

process.env.JWT_SECRET = JWT_SECRET;
process.env.NODE_ENV = "production";

const protectedRoutes = [
  { method: "GET", path: () => "/api/auth/me" },
  { method: "GET", path: () => "/api/records" },
  { method: "POST", path: () => "/api/records", body: { amount: 25, type: "expense", category: "Bench", date: "2026-01-01" } },
  { method: "PATCH", path: (ctx) => `/api/records/${ctx.recordIds[0]}`, body: { notes: "token-check" } },
  { method: "DELETE", path: (ctx) => `/api/records/${ctx.recordIds[0]}` },
  { method: "GET", path: () => "/api/dashboard/summary" },
  { method: "GET", path: () => "/api/dashboard/overview" },
  { method: "GET", path: () => "/api/dashboard/user-overview" },
  { method: "GET", path: (ctx) => `/api/dashboard/user/${ctx.viewerId}` },
  { method: "GET", path: () => "/api/users" },
  { method: "PATCH", path: (ctx) => `/api/users/${ctx.sacrificialId}`, body: { name: "Token check" } },
  { method: "DELETE", path: (ctx) => `/api/users/${ctx.sacrificialId}` }
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(baseUrl, method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

async function check(name, run) {
  try {
    await run();
    checks.push({ name, passed: true });
  } catch (error) {
    checks.push({ name, passed: false, error: error.message });
  }
}

function tokenFor(user, options) {
  return jwt.sign({ id: String(user._id), role: user.role }, JWT_SECRET, options);
}

function countSwaggerOperations(swagger) {
  return Object.values(swagger.paths).reduce(
    (total, pathItem) => total + Object.keys(pathItem).filter((key) =>
      ["get", "post", "put", "patch", "delete", "options", "head", "trace"].includes(key)
    ).length,
    0
  );
}

function explainSummary(explain) {
  const stages = [];
  function collect(node) {
    if (!node || typeof node !== "object") return;
    if (node.stage) stages.push(node.stage);
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") collect(value);
    }
  }
  collect(explain.queryPlanner && explain.queryPlanner.winningPlan);
  return {
    nReturned: explain.executionStats.nReturned,
    totalKeysExamined: explain.executionStats.totalKeysExamined,
    totalDocsExamined: explain.executionStats.totalDocsExamined,
    executionTimeMillis: explain.executionStats.executionTimeMillis,
    stages: [...new Set(stages)]
  };
}

async function expectedRecordTotals(FinancialRecord, match) {
  const [totals] = await FinancialRecord.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalIncome: {
          $sum: { $cond: [{ $eq: ["$type", "income"] }, "$amount", 0] }
        },
        totalExpense: {
          $sum: { $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0] }
        },
        recordCount: { $sum: 1 }
      }
    }
  ]);
  return totals || { totalIncome: 0, totalExpense: 0, recordCount: 0 };
}

function assertTotals(actual, expected, label) {
  assert(Math.abs(actual.totalIncome - expected.totalIncome) < 1e-8, `${label} income total changed`);
  assert(Math.abs(actual.totalExpense - expected.totalExpense) < 1e-8, `${label} expense total changed`);
}

function machineSpecs() {
  return {
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0] ? os.cpus()[0].model : "unknown",
    logicalProcessors: os.cpus().length,
    totalMemoryBytes: os.totalmem()
  };
}

function runAutocannon(options) {
  return new Promise((resolve, reject) => {
    autocannon(options, (error, result) => error ? reject(error) : resolve(result));
  });
}

async function run() {
  const parsedUri = new URL(MONGO_URI);
  assert(parsedUri.protocol === "mongodb:", "Refusing non-MongoDB connection URI");
  assert(parsedUri.hostname === MONGO_HOST, "Refusing any non-loopback MongoDB host");
  assert(Number(parsedUri.port) === MONGO_PORT, "Refusing unexpected MongoDB port");
  assert(parsedUri.pathname.slice(1) === DATABASE && DATABASE.startsWith("zorvyn_bench_"), "Refusing unexpected database name");

  mongoose.set("autoIndex", false);
  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  const database = mongoose.connection.db;
  const ping = await database.admin().command({ ping: 1 });
  assert(ping.ok === 1, "Local MongoDB ping failed");
  const serverInfo = await database.admin().command({ serverStatus: 1 });
  assert(String(serverInfo.process).toLowerCase().endsWith("mongod.exe"), "Connected endpoint is not the expected local MongoDB server process");
  assert(String(serverInfo.host).endsWith(`:${MONGO_PORT}`), "Connected MongoDB server reported an unexpected port");
  const existing = await database.admin().listDatabases({ nameOnly: true });
  assert(!existing.databases.some((db) => db.name === DATABASE), "Generated benchmark database already exists");

  const User = require("../src/models/User");
  const FinancialRecord = require("../src/models/FinancialRecord");
  const swagger = require("../src/swagger");
  const app = require("../src/app");
  await Promise.all([User.init(), FinancialRecord.init()]);
  await User.collection.createIndex({ email: 1 }, { unique: true });

  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const usersToInsert = Array.from({ length: USER_COUNT }, (_, index) => ({
    name: `Benchmark User ${index}`,
    email: `bench-${index}@zorvyn.invalid`,
    password: passwordHash,
    role: index === 0 ? "admin" : index === 1 ? "analyst" : "viewer",
    status: "active"
  }));
  const users = await User.insertMany(usersToInsert);
  const sacrificialUser = await User.create({
    name: "Temporary route fixture",
    email: "temporary-fixture@zorvyn.invalid",
    password: PASSWORD,
    role: "viewer"
  });

  const recordIds = {};
  const records = Array.from({ length: RECORD_COUNT }, (_, index) => {
    const ownerIndex = index % USER_COUNT;
    const owner = users[ownerIndex];
    if (index < 3) recordIds[index] = new mongoose.Types.ObjectId();
    return {
      _id: recordIds[index] || new mongoose.Types.ObjectId(),
      amount: ((index % 997) + 1) * 1.25,
      type: index % 2 === 0 ? "income" : "expense",
      category: ["Food", "Housing", "Salary", "Transport", "Utilities"][index % 5],
      date: new Date(Date.UTC(2024 + Math.floor(index / 2400), (index / 200 | 0) % 12, (index % 28) + 1)),
      notes: `Benchmark fixture ${index}`,
      createdBy: owner._id,
      createdAt: new Date(Date.UTC(2026, 0, 1) - index * 1000),
      updatedAt: new Date(Date.UTC(2026, 0, 1) - index * 1000)
    };
  });
  for (let offset = 0; offset < records.length; offset += 1000) {
    await FinancialRecord.insertMany(records.slice(offset, offset + 1000), { ordered: true });
  }
  assert(await User.countDocuments() === USER_COUNT + 1, "Expected 100 seeded users and one temporary route fixture");
  assert(await FinancialRecord.countDocuments() === RECORD_COUNT, "Expected 12,000 seeded financial records");

  const admin = users[0];
  const analyst = users[1];
  const viewer = users[2];
  const roleUsers = { admin, analyst, viewer };
  const roleTokens = Object.fromEntries(
    Object.entries(roleUsers).map(([role, user]) => [role, tokenFor(user)])
  );
  const userIds = Object.fromEntries(
    Object.entries(roleUsers).map(([role, user]) => [role, String(user._id)])
  );
  const recordByRole = {
    admin: String(recordIds[0]),
    analyst: String(recordIds[1]),
    viewer: String(recordIds[2])
  };
  const context = {
    viewerId: userIds.viewer,
    sacrificialId: String(sacrificialUser._id),
    recordIds: Object.values(recordByRole)
  };

  app.router.stack = app.router.stack.filter((layer) => layer.name !== "logger");
  httpServer = await new Promise((resolve, reject) => {
    const listener = app.listen(0, MONGO_HOST, () => resolve(listener));
    listener.once("error", reject);
  });
  const address = httpServer.address();
  const baseUrl = `http://${MONGO_HOST}:${address.port}`;
  assert(address.address === MONGO_HOST, "HTTP test server did not bind exclusively to loopback");

  const publicRouteCount = 2;
  const apiEndpointCount = protectedRoutes.length + publicRouteCount;
  const actualApiMethodsIncludingHealth = apiEndpointCount + 1;
  const roleCasesStart = checks.length;
  const routeExpectations = [
    { method: "GET", path: () => "/api/auth/me", allowed: ["admin", "analyst", "viewer"], body: null },
    { method: "GET", path: () => "/api/records", allowed: ["admin", "analyst", "viewer"], body: null },
    { method: "POST", path: () => "/api/records", allowed: ["admin", "viewer"], body: { amount: 25, type: "expense", category: "Bench", date: "2026-01-01" } },
    { method: "PATCH", path: (role) => `/api/records/${recordByRole[role]}`, allowed: ["admin", "viewer"], body: { notes: "Updated by role test" } },
    { method: "DELETE", path: (role) => `/api/records/${recordByRole[role]}`, allowed: ["admin", "viewer"], body: null },
    { method: "GET", path: () => "/api/dashboard/summary", allowed: ["admin", "analyst", "viewer"], body: null },
    { method: "GET", path: () => "/api/dashboard/overview", allowed: ["admin", "analyst"], body: null },
    { method: "GET", path: () => "/api/dashboard/user-overview", allowed: ["admin", "analyst"], body: null },
    { method: "GET", path: () => `/api/dashboard/user/${userIds.viewer}`, allowed: ["admin", "analyst"], body: null },
    { method: "GET", path: () => "/api/users", allowed: ["admin"], body: null },
    { method: "PATCH", path: () => `/api/users/${context.sacrificialId}`, allowed: ["admin"], body: { name: "Updated temporary fixture" } },
    { method: "DELETE", path: () => `/api/users/${context.sacrificialId}`, allowed: ["admin"], body: null }
  ];

  for (const [role, user] of Object.entries(roleUsers)) {
    for (const route of routeExpectations) {
      const expected = route.allowed.includes(role)
        ? route.method === "POST" ? 201 : 200
        : 403;
      const routePath = route.path(role);
      const name = `${role} ${route.method} ${routePath}`;
      await check(name, async () => {
        const result = await request(baseUrl, route.method, routePath, roleTokens[role], route.body || undefined);
        assert(result.status === expected, `expected HTTP ${expected}, got ${result.status}`);
        if (routePath === "/api/records" && expected === 200) {
          const filter = role === "viewer" ? { createdBy: user._id } : {};
          const totalCount = await FinancialRecord.countDocuments(filter);
          assert(result.data.records.length <= 50, "record list exceeded the default page size");
          assert(result.data.count === result.data.records.length, "record page count does not match its records");
          assert(result.data.totalCount === totalCount, "record totalCount does not match the visible records");
          assert(result.data.page === 1 && result.data.limit === 50, "record list returned unexpected pagination metadata");
          assert(result.data.totalPages === Math.ceil(totalCount / 50), "record totalPages is incorrect");
        }
        if (role === "viewer" && routePath === "/api/records" && expected === 200) {
          assert(result.data.records.every((record) => String(record.createdBy._id) === String(user._id)), "viewer received another user's record");
        }
        if (routePath === "/api/dashboard/summary" && expected === 200) {
          const expectedTotals = await expectedRecordTotals(
            FinancialRecord,
            role === "viewer" ? { createdBy: user._id } : {}
          );
          assert(result.data.summary.recordCount === expectedTotals.recordCount, "dashboard summary recordCount changed");
          assertTotals(result.data.summary, expectedTotals, "dashboard summary");
          assertTotals({
            totalIncome: result.data.categoryBreakdown.reduce((sum, item) => sum + item.income, 0),
            totalExpense: result.data.categoryBreakdown.reduce((sum, item) => sum + item.expense, 0)
          }, expectedTotals, "dashboard summary categories");
          assertTotals({
            totalIncome: result.data.monthlyTrends.reduce((sum, item) => sum + item.income, 0),
            totalExpense: result.data.monthlyTrends.reduce((sum, item) => sum + item.expense, 0)
          }, expectedTotals, "dashboard summary months");
        }
        if (routePath === "/api/dashboard/overview" && expected === 200) {
          const expectedTotals = await expectedRecordTotals(FinancialRecord, {});
          assert(result.data.summary.totalRecords === expectedTotals.recordCount, "dashboard overview totalRecords changed");
          assert(result.data.summary.totalUsers === await User.countDocuments(), "dashboard overview totalUsers changed");
          assertTotals(result.data.summary, expectedTotals, "dashboard overview");
          assertTotals({
            totalIncome: result.data.categoryBreakdown.reduce((sum, item) => sum + item.income, 0),
            totalExpense: result.data.categoryBreakdown.reduce((sum, item) => sum + item.expense, 0)
          }, expectedTotals, "dashboard overview categories");
        }
        if (routePath === "/api/dashboard/user-overview" && expected === 200) {
          const expectedTotals = await expectedRecordTotals(FinancialRecord, {});
          const grouped = await FinancialRecord.aggregate([
            {
              $group: {
                _id: "$createdBy",
                totalIncome: {
                  $sum: { $cond: [{ $eq: ["$type", "income"] }, "$amount", 0] }
                },
                totalExpense: {
                  $sum: { $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0] }
                },
                recordCount: { $sum: 1 }
              }
            }
          ]);
          const byUser = new Map(grouped.map((item) => [String(item._id), item]));
          assert(result.data.length === await User.countDocuments(), "users overview omitted or duplicated users");
          for (const item of result.data) {
            const userTotals = byUser.get(String(item.userId)) || {
              totalIncome: 0,
              totalExpense: 0,
              recordCount: 0
            };
            assert(item.recordCount === userTotals.recordCount, "per-user recordCount changed");
            assertTotals(item, userTotals, "per-user dashboard");
          }
          assert(result.data.reduce((sum, item) => sum + item.recordCount, 0) === expectedTotals.recordCount, "per-user record counts do not sum to the global total");
          assertTotals({
            totalIncome: result.data.reduce((sum, item) => sum + item.totalIncome, 0),
            totalExpense: result.data.reduce((sum, item) => sum + item.totalExpense, 0)
          }, expectedTotals, "users overview");
        }
        if (routePath.startsWith("/api/dashboard/user/") && expected === 200) {
          const expectedTotals = await expectedRecordTotals(FinancialRecord, { createdBy: viewer._id });
          assert(result.data.summary.recordCount === expectedTotals.recordCount, "user dashboard recordCount changed");
          assertTotals(result.data.summary, expectedTotals, "user dashboard");
        }
      });
    }
  }
  const roleCaseCount = checks.length - roleCasesStart;

  const invalidToken = jwt.sign({ id: userIds.viewer, role: "viewer" }, "not-the-test-secret");
  const expiredToken = jwt.sign({ id: userIds.viewer, role: "viewer" }, JWT_SECRET, { expiresIn: "-1s" });
  for (const route of protectedRoutes) {
    for (const [label, token] of [["missing", undefined], ["invalid", invalidToken], ["expired", expiredToken]]) {
      await check(`${label} token rejected: ${route.method} ${route.path(context)}`, async () => {
        const result = await request(baseUrl, route.method, route.path(context), token, route.body);
        assert(result.status === 401, `expected HTTP 401, got ${result.status}`);
      });
    }
  }

  const foreignRecord = await FinancialRecord.findOne({
    createdBy: { $ne: viewer._id }
  }).select("_id amount notes");
  for (const [method, body] of [
    ["PATCH", { notes: "should not modify foreign record" }],
    ["DELETE", undefined]
  ]) {
    await check(`viewer cannot ${method.toLowerCase()} another user's record`, async () => {
      const result = await request(baseUrl, method, `/api/records/${foreignRecord._id}`, roleTokens.viewer, body);
      assert(result.status === 403, `expected HTTP 403, got ${result.status}`);
      const stillExists = await FinancialRecord.exists({ _id: foreignRecord._id });
      assert(Boolean(stillExists), "foreign record was deleted");
      if (method === "PATCH") {
        const unchanged = await FinancialRecord.findById(foreignRecord._id).select("notes");
        assert(unchanged.notes === foreignRecord.notes, "foreign record was modified");
      }
    });
  }

  const recordCollection = FinancialRecord.collection;
  const beforeIndexes = {
    globalCreatedAt: explainSummary(await recordCollection.find({}).sort({ createdAt: -1 }).explain("executionStats")),
    viewerCreatedAt: explainSummary(await recordCollection.find({ createdBy: viewer._id }).sort({ createdAt: -1 }).explain("executionStats"))
  };
  await recordCollection.createIndex({ createdAt: -1 });
  await recordCollection.createIndex({ createdBy: 1, createdAt: -1 });
  const afterIndexes = {
    globalCreatedAt: explainSummary(await recordCollection.find({}).sort({ createdAt: -1 }).explain("executionStats")),
    viewerCreatedAt: explainSummary(await recordCollection.find({ createdBy: viewer._id }).sort({ createdAt: -1 }).explain("executionStats"))
  };

  const workloads = [
    { name: "login", method: "POST", path: "/api/auth/login", body: { email: admin.email, password: PASSWORD } },
    { name: "record-list", method: "GET", path: "/api/records", token: roleTokens.admin },
    { name: "dashboard-summary", method: "GET", path: "/api/dashboard/summary", token: roleTokens.viewer },
    { name: "dashboard-overview", method: "GET", path: "/api/dashboard/overview", token: roleTokens.admin },
    { name: "dashboard-user-overview", method: "GET", path: "/api/dashboard/user-overview", token: roleTokens.analyst },
    { name: "dashboard-user-detail", method: "GET", path: `/api/dashboard/user/${userIds.viewer}`, token: roleTokens.analyst }
  ];
  for (const workload of workloads) {
    for (const connections of [10, 50]) {
      const label = `${workload.name} ${connections} connections`;
      try {
        const options = {
          url: `${baseUrl}${workload.path}`,
          connections,
          duration: 30,
          method: workload.method,
          headers: workload.token ? { authorization: `Bearer ${workload.token}` } : undefined,
          body: workload.body ? JSON.stringify(workload.body) : undefined,
          renderProgressBar: false,
          title: label
        };
        if (workload.body) options.headers = { ...(options.headers || {}), "content-type": "application/json" };
        const result = await runAutocannon(options);
        const statusCodeErrors = result.non2xx || 0;
        loadResults.push({
          workload: workload.name,
          connections,
          durationSeconds: 30,
          averageLatencyMs: result.latency.average,
          p97_5LatencyMs: result.latency.p97_5,
          requestsPerSecond: result.requests.average,
          errors: result.errors || 0,
          non2xxResponses: statusCodeErrors,
          completedResponses: result.latency.totalCount,
          requestsSent: result.requests.sent,
          errorBreakdown: {
            errors: result.errors || 0,
            timeouts: result.timeouts || 0,
            mismatches: result.mismatches || 0,
            resets: result.resets || 0,
            non2xxResponses: statusCodeErrors
          }
        });
      } catch (error) {
        loadResults.push({
          workload: workload.name,
          connections,
          durationSeconds: 30,
          error: error.message
        });
      }
    }
  }

  const actualModels = require("node:fs").readdirSync(require("node:path").join(__dirname, "..", "src", "models"))
    .filter((name) => name.endsWith(".js"));
  const swaggerOperationCount = countSwaggerOperations(swagger);
  const report = {
    safety: {
      mongoHost: MONGO_HOST,
      mongoPort: MONGO_PORT,
      database: DATABASE,
      localMongoServerVersion: serverInfo.version,
      noExternalServicesUsed: true
    },
    counts: {
      apiRouteMethods: apiEndpointCount,
      protectedRouteMethods: protectedRoutes.length,
      modelFiles: actualModels.length,
      swaggerDocumentedOperations: swaggerOperationCount,
      swaggerMissingActualOperations: ["/api/auth/me", "/"]
    },
    seeded: {
      users: USER_COUNT,
      temporaryRouteFixtureUsers: 1,
      financialRecords: RECORD_COUNT
    },
    accessTests: {
      roleMatrix: {
        passed: checks.slice(0, roleCaseCount).filter((item) => item.passed).length,
        failed: checks.slice(0, roleCaseCount).filter((item) => !item.passed).length,
        total: roleCaseCount
      },
      missingInvalidExpiredTokens: {
        passed: checks.slice(roleCaseCount, roleCaseCount + protectedRoutes.length * 3).filter((item) => item.passed).length,
        failed: checks.slice(roleCaseCount, roleCaseCount + protectedRoutes.length * 3).filter((item) => !item.passed).length,
        total: protectedRoutes.length * 3
      },
      crossUserRecordAccess: checks.slice(roleCaseCount + protectedRoutes.length * 3),
      failures: checks.filter((item) => !item.passed)
    },
    explain: { beforeIndexes, afterIndexes },
    createdTestIndexes: [
      { createdAt: -1, name: "createdAt_-1" },
      { createdBy: 1, createdAt: -1, name: "createdBy_1_createdAt_-1" }
    ],
    machine: machineSpecs(),
    rateLimiting: "No rate-limiting middleware is configured in the inspected application routes or app middleware.",
    loadTests: loadResults
  };
  report.counts.apiRouteMethodsIncludingHealth = actualApiMethodsIncludingHealth;
  console.log(JSON.stringify(report, null, 2));
  if (checks.some((item) => !item.passed) || loadResults.some((item) =>
    item.error || item.errors > 0 || item.non2xxResponses > 0
  )) {
    process.exitCode = 1;
  }
}

run()
  .catch((error) => {
    console.error(JSON.stringify({ fatal: error.message, machine: machineSpecs() }, null, 2));
    process.exitCode = 1;
  })
  .finally(async () => {
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    if (mongoose.connection.readyState === 1) {
      try {
        await mongoose.connection.db.dropDatabase();
      } finally {
        await mongoose.disconnect();
      }
    }
  });

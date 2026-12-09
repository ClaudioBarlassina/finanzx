const fs = require("node:fs");
const path = require("node:path");
const { MongoClient, ServerApiVersion } = require("mongodb");

function loadEnvFile(filePath = path.join(__dirname, ".env")) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

async function ensureIndexes(db) {
  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("households").createIndex({ inviteCode: 1 }, { unique: true }),
    db.collection("commitments").createIndex({ householdId: 1, startMonth: 1 }),
    db.collection("commitments").createIndex({ householdId: 1, id: 1 }, { unique: true }),
    db.collection("commitment_payments").createIndex(
      { householdId: 1, commitmentId: 1, month: 1 },
      { unique: true }
    ),
    db.collection("movements").createIndex({ householdId: 1, date: -1 }),
    db.collection("movements").createIndex({ householdId: 1, id: 1 }, { unique: true }),
    db.collection("movements").createIndex({ householdId: 1, commitmentId: 1, commitmentMonth: 1 })
  ]);
}

function todayDateString(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function commitmentMovementId(commitmentId, month) {
  return `commit:${commitmentId}:${month}`;
}

function createStore(db) {
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const households = db.collection("households");
  const commitments = db.collection("commitments");
  const payments = db.collection("commitment_payments");
  const movements = db.collection("movements");

  return {
    async findUserByEmail(email) {
      return users.findOne({ email });
    },

    async findUserById(id) {
      return users.findOne({ id });
    },

    async createUserWithHousehold({ user, household }) {
      await households.insertOne(household);
      try {
        await users.insertOne(user);
      } catch (error) {
        await households.deleteOne({ id: household.id }).catch(() => {});
        throw error;
      }
      return { user, household };
    },

    async createSession(session) {
      await sessions.insertOne(session);
    },

    async findSessionByTokenHash(tokenHash) {
      const session = await sessions.findOne({ tokenHash });
      if (!session) return null;
      if (new Date(session.expiresAt).getTime() <= Date.now()) {
        await sessions.deleteOne({ tokenHash }).catch(() => {});
        return null;
      }
      return session;
    },

    async deleteSessionByTokenHash(tokenHash) {
      await sessions.deleteOne({ tokenHash });
    },

    async getHouseholdContext(householdId) {
      const household = await households.findOne({ id: householdId });
      if (!household) return null;
      const memberDocs = await users
        .find({ householdId }, { projection: { _id: 0, id: 1, name: 1, email: 1 } })
        .toArray();
      return {
        household: {
          id: household.id,
          name: household.name,
          inviteCode: household.inviteCode,
          ownerId: household.ownerId
        },
        members: memberDocs
      };
    },

    async joinHouseholdByInviteCode({ userId, inviteCode }) {
      const target = await households.findOne({ inviteCode });
      if (!target) return null;
      await users.updateOne({ id: userId }, { $set: { householdId: target.id, updatedAt: new Date() } });
      await households.updateOne({ id: target.id }, { $addToSet: { memberIds: userId } });
      return this.getHouseholdContext(target.id);
    },

    async regenerateInviteCode({ householdId, inviteCode }) {
      await households.updateOne({ id: householdId }, { $set: { inviteCode, updatedAt: new Date() } });
      return this.getHouseholdContext(householdId);
    },

    async getHouseholdData(householdId) {
      const [commitmentList, movementList, paymentList, context] = await Promise.all([
        commitments.find({ householdId }, { projection: { _id: 0, householdId: 0 } }).toArray(),
        movements.find({ householdId }, { projection: { _id: 0, householdId: 0 } }).toArray(),
        payments.find({ householdId }, { projection: { _id: 0, commitmentId: 1, month: 1 } }).toArray(),
        this.getHouseholdContext(householdId)
      ]);
      return {
        commitments: commitmentList,
        movements: movementList,
        paid: paymentList.map((item) => `${item.commitmentId}:${item.month}`),
        household: context ? context.household : null,
        members: context ? context.members : []
      };
    },

    async createCommitment(householdId, doc) {
      await commitments.insertOne({ ...doc, householdId });
      return doc;
    },

    async updateCommitment(householdId, id, fields) {
      const result = await commitments.findOneAndUpdate(
        { householdId, id },
        { $set: { ...fields, updatedAt: new Date() } },
        { returnDocument: "after", projection: { _id: 0, householdId: 0 } }
      );
      return result;
    },

    async deleteCommitment(householdId, id) {
      const result = await commitments.deleteOne({ householdId, id });
      if (result.deletedCount > 0) {
        await Promise.all([
          payments.deleteMany({ householdId, commitmentId: id }),
          movements.deleteMany({ householdId, source: "commitment", commitmentId: id })
        ]);
        return true;
      }
      return false;
    },

    async togglePayment(householdId, commitmentId, month, userId, paidDate) {
      const commitment = await commitments.findOne(
        { householdId, id: commitmentId },
        { projection: { _id: 0, id: 1, title: 1, amount: 1 } }
      );
      if (!commitment) return null;

      const key = `${commitmentId}:${month}`;
      const movementId = commitmentMovementId(commitmentId, month);
      const existing = await payments.findOne({ householdId, commitmentId, month });

      if (existing) {
        await payments.deleteOne({ _id: existing._id });
        await movements.deleteOne({ householdId, id: movementId });
        return { paid: false, key };
      }

      await payments.insertOne({
        householdId,
        commitmentId,
        month,
        paidBy: userId,
        paidAt: new Date()
      });

      const now = new Date();
      await movements.updateOne(
        { householdId, id: movementId },
        {
          $set: {
            title: commitment.title,
            amount: commitment.amount,
            type: "expense",
            category: "Compromisos",
            date: typeof paidDate === "string" ? paidDate : todayDateString(),
            source: "commitment",
            commitmentId,
            commitmentMonth: month,
            updatedAt: now
          },
          $setOnInsert: {
            householdId,
            id: movementId,
            createdBy: userId,
            createdAt: now
          }
        },
        { upsert: true }
      );
      return { paid: true, key };
    },

    async createMovement(householdId, doc) {
      await movements.insertOne({ ...doc, householdId });
      return doc;
    },

    async updateMovement(householdId, id, fields) {
      return movements.findOneAndUpdate(
        { householdId, id },
        { $set: { ...fields, updatedAt: new Date() } },
        { returnDocument: "after", projection: { _id: 0, householdId: 0 } }
      );
    },

    async deleteMovement(householdId, id) {
      const result = await movements.deleteOne({ householdId, id });
      return result.deletedCount > 0;
    },

    async importData(householdId, userId, { commitments: incomingCommitments, movements: incomingMovements, paid: incomingPaid }) {
      if (incomingCommitments.length) {
        await commitments.bulkWrite(
          incomingCommitments.map((item) => ({
            updateOne: {
              filter: { householdId, id: item.id },
              update: { $setOnInsert: { ...item, householdId, createdBy: userId } },
              upsert: true
            }
          })),
          { ordered: false }
        );
      }

      if (incomingMovements.length) {
        await movements.bulkWrite(
          incomingMovements.map((item) => ({
            updateOne: {
              filter: { householdId, id: item.id },
              update: { $setOnInsert: { ...item, householdId, createdBy: userId } },
              upsert: true
            }
          })),
          { ordered: false }
        );
      }

      if (incomingPaid.length) {
        await payments.bulkWrite(
          incomingPaid.map(({ commitmentId, month }) => ({
            updateOne: {
              filter: { householdId, commitmentId, month },
              update: {
                $setOnInsert: {
                  householdId,
                  commitmentId,
                  month,
                  paidBy: userId,
                  paidAt: new Date()
                }
              },
              upsert: true
            }
          })),
          { ordered: false }
        );
      }

      return this.getHouseholdData(householdId);
    }
  };
}

async function connectMongo({
  uri = process.env.MONGODB_URI,
  dbName = process.env.MONGODB_DB || "finanzx"
} = {}) {
  if (!uri || !String(uri).trim()) {
    const error = new Error("MONGODB_URI no está configurada.");
    error.code = "MONGODB_URI_MISSING";
    throw error;
  }

  const client = new MongoClient(String(uri).trim(), {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true
    },
    serverSelectionTimeoutMS: 8000
  });

  try {
    await client.connect();
    const db = client.db(dbName);
    await ensureIndexes(db);
    return {
      client,
      db,
      dbName,
      store: createStore(db),
      close: async () => {
        await client.close();
      }
    };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

module.exports = {
  loadEnvFile,
  connectMongo,
  createStore
};

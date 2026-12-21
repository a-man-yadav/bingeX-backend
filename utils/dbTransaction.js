const mongoose = require('mongoose');

const isTransactionUnsupportedError = (error) => {
  if (!error) return false;
  if (error.code === 20 || error.codeName === 'IllegalOperation') return true;
  const msg = String(error.message || '');
  return (
    /Transaction numbers are only allowed on a replica set member or mongos/i.test(msg) ||
    /does not support transactions|sessions are not supported/i.test(msg)
  );
};

/**
 * Runs a multi-document database operation inside a MongoDB transaction when supported
 * (e.g., MongoDB Atlas replica set). Falls back to direct execution with compensating
 * rollback hooks on standalone MongoDB instances that do not support transactions.
 */
const runInTransaction = async (operation) => {
  const execute = async (session) => {
    const rollbacks = [];
    const onRollback = (fn) => {
      if (!session && typeof fn === 'function') {
        rollbacks.push(fn);
      }
    };

    try {
      return await operation(session, onRollback);
    } catch (error) {
      for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
        try {
          await rollbacks[i]();
        } catch (rollbackError) {
          console.error('Rollback warning:', rollbackError.message);
        }
      }
      throw error;
    }
  };

  if (typeof mongoose.startSession !== 'function') {
    return execute(null);
  }

  let session;
  try {
    session = await mongoose.startSession();
  } catch (error) {
    if (isTransactionUnsupportedError(error)) {
      return execute(null);
    }
    throw error;
  }

  try {
    let result;
    await session.withTransaction(async () => {
      result = await execute(session);
    });
    return result;
  } catch (error) {
    if (isTransactionUnsupportedError(error)) {
      return execute(null);
    }
    throw error;
  } finally {
    await session.endSession().catch(() => {});
  }
};

module.exports = {
  isTransactionUnsupportedError,
  runInTransaction,
};

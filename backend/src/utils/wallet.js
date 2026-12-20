const { sequelize, Wallet, WalletTransaction } = require('../models');
const { ValidationError } = require('./CustomError');

function writeTransaction() {
  return sequelize.transaction(sequelize.getDialect() === 'sqlite' ? { type: 'IMMEDIATE' } : {});
}

async function postAmount(userId, type, amount, description, transaction) {
  const [wallet] = await Wallet.findOrCreate({ where: { userId }, defaults: { balance: 0 }, transaction });
  await wallet.reload({ transaction, lock: transaction.LOCK.UPDATE });
  const cents = Math.round(Number(wallet.balance) * 100);
  const delta = Math.round(amount * 100);
  const balance = (cents + (type === 'debit' ? -delta : delta)) / 100;
  if (balance < 0) throw new ValidationError('Insufficient wallet balance. Please top up.');
  if (!Number.isFinite(balance) || balance > 99999999.99) throw new ValidationError('Amount exceeds wallet limit');
  await wallet.update({ balance }, { transaction });
  await WalletTransaction.create({ walletId: wallet.id, userId, transactionType: type, amount, balanceAfter: balance, description }, { transaction });
  return balance;
}

module.exports = { writeTransaction, postAmount };

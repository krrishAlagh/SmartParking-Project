const { writeTransaction, postAmount } = require('../utils/wallet');
const { Wallet, WalletTransaction } = require('../models');
const { successResponse } = require('../utils/response');
const { NotFoundError } = require('../utils/CustomError');

const getBalance = async (req, res, next) => {
  try {
    const [wallet] = await Wallet.findOrCreate({ where: { userId: req.user.id }, defaults: { balance: 0 } });
    successResponse(res, { balance: parseFloat(wallet.balance) });
  } catch (error) {
    next(error);
  }
};

const topUp = async (req, res, next) => {
  let transaction;
  try {
    const { amount } = req.body;
    if (!/^\d{1,8}(\.\d{1,2})?$/.test(String(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ success: false, message: 'Enter a positive amount with up to two decimal places' });
    }
    transaction = await writeTransaction();
    const balance = await postAmount(req.user.id, 'credit', Number(amount), 'Simulated wallet top-up', transaction);
    await transaction.commit();
    successResponse(res, { balance }, 'Wallet topped up successfully');
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    next(error);
  }
};

const getTransactions = async (req, res, next) => {
    try {
        const transactions = await WalletTransaction.findAll({
            where: { userId: req.user.id },
            order: [['createdAt', 'DESC']],
            limit: 20
        });
        successResponse(res, { transactions });
    } catch (error) {
        next(error);
    }
};

module.exports = {
  getBalance,
  topUp,
  getTransactions
};

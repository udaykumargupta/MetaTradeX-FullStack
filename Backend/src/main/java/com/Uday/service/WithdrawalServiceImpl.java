package com.Uday.service;

import com.Uday.domain.WalletTransactionType;
import com.Uday.domain.WithdrawalStatus;
import com.Uday.model.User;
import com.Uday.model.Wallet;
import com.Uday.model.Withdrawal;
import com.Uday.repository.WithdrawalRepository;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDateTime;
import java.util.List;

@Service
public class WithdrawalServiceImpl implements WithdrawalService{

    @Autowired
    private WithdrawalRepository withdrawalRepository;

    @Autowired
    private WalletService walletService;

    @Autowired
    private TransactionService transactionService;

    @Override

    public Withdrawal requestWithdrawal(Long amount, User user) {
       Withdrawal withdrawal=new Withdrawal();
       withdrawal.setAmount(amount);
       withdrawal.setUser(user);
       withdrawal.setStatus(WithdrawalStatus.PENDING);
        return withdrawalRepository.save(withdrawal);
    }

    // Approve or decline a pending withdrawal, once. A declined withdrawal's amount goes back to the wallet of
    // the user who asked for it (it was taken from that wallet when the request was made).
    @Override
    @Transactional
    public Withdrawal proceedWithdrawal(Long withdrawalId, boolean accept) throws Exception {
        Withdrawal withdrawal = withdrawalRepository.findById(withdrawalId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Withdrawal not found"));
        if (withdrawal.getStatus() != WithdrawalStatus.PENDING) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "This withdrawal was already processed");
        }

        withdrawal.setDate(LocalDateTime.now());
        withdrawal.setStatus(accept ? WithdrawalStatus.SUCCESS : WithdrawalStatus.DECLINE);
        Withdrawal saved = withdrawalRepository.save(withdrawal);

        if (!accept) {
            Wallet requesterWallet = walletService.getUserWallet(withdrawal.getUser());
            walletService.addBalance(requesterWallet, withdrawal.getAmount());
            transactionService.createTransaction(requesterWallet, WalletTransactionType.ADD_MONEY,
                    withdrawal.getId(), "withdrawal declined: refund", withdrawal.getAmount());
        }
        return saved;
    }

    @Override
    public List<Withdrawal> getUserWithdrawalHistory(User user) {
        return withdrawalRepository.findByUserId(user.getId());
    }

    @Override
    public List<Withdrawal> getAllWithdrawalRequest() {
        return withdrawalRepository.findAll();
    }
}

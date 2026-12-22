package com.Uday.controller;


import com.Uday.domain.USER_ROLE;
import com.Uday.domain.WalletTransactionType;
import com.Uday.model.User;
import com.Uday.model.Wallet;
import com.Uday.model.WalletTransaction;
import com.Uday.model.Withdrawal;
import com.Uday.service.TransactionService;
import com.Uday.service.UserService;
import com.Uday.service.WalletService;
import com.Uday.service.WithdrawalService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;
import java.util.List;

@RestController
public class WithdrawalController {

    @Autowired
    private WithdrawalService withdrawalService;

    @Autowired
    private WalletService walletService;

    @Autowired
    private UserService userService;

    @Autowired
    private TransactionService transactionService;

    private static void requireAdmin(User user) {
        if (user.getRole() != USER_ROLE.ROLE_ADMIN) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Admins only");
        }
    }

    @PostMapping("/api/withdrawal/{amount}")
    public ResponseEntity<?>withdrawalRequest(
            @PathVariable Long amount,
            @RequestHeader("Authorization")String jwt)throws Exception{
        User user=userService.findUserProfileByJwt(jwt);
        Wallet userWallet=walletService.getUserWallet(user);

        if (amount == null || amount <= 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The amount must be more than zero");
        }
        BigDecimal balance = userWallet.getBalance() == null ? BigDecimal.ZERO : userWallet.getBalance();
        if (balance.compareTo(BigDecimal.valueOf(amount)) < 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Insufficient balance");
        }

        Withdrawal withdrawal=withdrawalService.requestWithdrawal(amount,user);
        walletService.addBalance(userWallet,-withdrawal.getAmount());

        WalletTransaction walletTransaction=transactionService.createTransaction(
                userWallet,
                WalletTransactionType.WITHDRAWAL,null,
                "bank account withdrawal",
                withdrawal.getAmount()
        );

        return new ResponseEntity<>(withdrawal, HttpStatus.OK);
    }

    @PostMapping("/api/admin/withdrawal/{id}/proceed/{accept}")
    public ResponseEntity<?>proceedWithdrawal(
            @PathVariable Long id,
            @PathVariable boolean accept,
            @RequestHeader("Authorization")String jwt)throws Exception{
        requireAdmin(userService.findUserProfileByJwt(jwt));

        // approves or declines once; a decline refunds the requester (see WithdrawalServiceImpl)
        Withdrawal withdrawal=withdrawalService.proceedWithdrawal(id,accept);
        return new ResponseEntity<>(withdrawal,HttpStatus.OK);
    }
    @GetMapping("/api/withdrawal")
    public ResponseEntity<List<Withdrawal>>getWithdrawalHistory(
            @RequestHeader("Authorization")String jwt)throws Exception{
        User user=userService.findUserProfileByJwt(jwt);

        List<Withdrawal> withdrawal=withdrawalService.getUserWithdrawalHistory(user);

        return new ResponseEntity<>(withdrawal,HttpStatus.OK);
    }
    @GetMapping("/api/admin/withdrawal")
    public ResponseEntity<List<Withdrawal>> getAllWithdrawalRequest(
            @RequestHeader("Authorization")String jwt)throws Exception {
        requireAdmin(userService.findUserProfileByJwt(jwt));

        List<Withdrawal> withdrawal = withdrawalService.getAllWithdrawalRequest();
        return new ResponseEntity<>(withdrawal, HttpStatus.OK);
    }

}

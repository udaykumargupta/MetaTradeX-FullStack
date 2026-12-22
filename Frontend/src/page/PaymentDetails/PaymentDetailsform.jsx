import { useEffect } from "react";
import PropTypes from "prop-types";
import { useForm } from "react-hook-form";
import { AuthInput, SubmitButton } from "@/page/Auth/AuthField";

// The bank account withdrawals are paid to: add it, or edit it (pre-filled from initialData). The account
// number is typed twice; only the details (not the confirmation) go to onSubmit.

const EMPTY = { accountHolderName: "", accountNumber: "", confirmAccountNumber: "", ifsc: "", bankName: "" };

const PaymentDetailsform = ({ onSubmit, initialData }) => {
  const {
    register,
    handleSubmit,
    reset,
    getValues,
    formState: { errors, isSubmitting },
  } = useForm({ defaultValues: EMPTY });

  useEffect(() => {
    if (initialData) reset({ ...EMPTY, ...initialData, confirmAccountNumber: initialData.accountNumber || "" });
  }, [initialData, reset]);

  // eslint-disable-next-line no-unused-vars -- the confirmation is only checked, never sent
  const submit = ({ confirmAccountNumber, ...details }) =>
    onSubmit({
      accountHolderName: details.accountHolderName.trim(),
      accountNumber: details.accountNumber.trim(),
      ifsc: details.ifsc.trim().toUpperCase(),
      bankName: details.bankName.trim(),
    });

  return (
    <form onSubmit={handleSubmit(submit)} className="flex flex-col gap-4" noValidate>
      <AuthInput
        label="Account holder name"
        placeholder="Name as on the bank account"
        autoComplete="name"
        error={errors.accountHolderName?.message}
        {...register("accountHolderName", { required: "Enter the account holder's name" })}
      />
      <AuthInput
        label="Account number"
        inputMode="numeric"
        placeholder="Account number"
        autoComplete="off"
        error={errors.accountNumber?.message}
        {...register("accountNumber", {
          required: "Enter the account number",
          pattern: { value: /^\d{6,20}$/, message: "Use 6 to 20 digits" },
        })}
      />
      <AuthInput
        label="Confirm account number"
        inputMode="numeric"
        placeholder="Type it again"
        autoComplete="off"
        error={errors.confirmAccountNumber?.message}
        {...register("confirmAccountNumber", {
          required: "Confirm the account number",
          validate: (v) => v === getValues("accountNumber") || "The account numbers don't match",
        })}
      />
      <div className="grid grid-cols-2 gap-4">
        <AuthInput
          label="IFSC code"
          placeholder="ABCD0123456"
          autoComplete="off"
          error={errors.ifsc?.message}
          {...register("ifsc", {
            required: "Enter the IFSC code",
            pattern: { value: /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, message: "11 characters, like ABCD0123456" },
          })}
        />
        <AuthInput
          label="Bank name"
          placeholder="Bank"
          autoComplete="off"
          error={errors.bankName?.message}
          {...register("bankName", { required: "Enter the bank's name" })}
        />
      </div>
      <SubmitButton loading={isSubmitting}>{initialData ? "Save changes" : "Add bank account"}</SubmitButton>
    </form>
  );
};

PaymentDetailsform.propTypes = {
  onSubmit: PropTypes.func.isRequired,
  initialData: PropTypes.object,
};

export default PaymentDetailsform;

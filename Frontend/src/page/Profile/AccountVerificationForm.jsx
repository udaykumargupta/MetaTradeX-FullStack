import PropTypes from "prop-types";
import { useForm } from "react-hook-form";
import { AuthInput, SubmitButton } from "@/page/Auth/AuthField";

// The code step of turning on two-factor authentication: collects the emailed code and hands it to the parent.

const AccountVerificationForm = ({ onSubmit }) => {
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm({ defaultValues: { otp: "" } });

  return (
    <form onSubmit={handleSubmit(({ otp }) => onSubmit(otp))} className="flex flex-col gap-5" noValidate>
      <p className="text-[13px] text-[#adb1b8]">Enter the 6-digit code we sent to your email.</p>
      <AuthInput
        label="Verification code"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        placeholder="6-digit code"
        error={errors.otp?.message}
        {...register("otp", { required: "Enter the code from your email" })}
      />
      <SubmitButton loading={isSubmitting}>Verify</SubmitButton>
    </form>
  );
};

AccountVerificationForm.propTypes = {
  onSubmit: PropTypes.func.isRequired,
};

export default AccountVerificationForm;

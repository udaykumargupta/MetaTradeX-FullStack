import { useState } from "react";
import { useForm } from "react-hook-form";
import axios from "axios";
import { useNavigate } from "react-router-dom";
import { CheckCircledIcon } from "@radix-ui/react-icons";
import { API_BASE_URL } from "@/config/api";
import AuthShell from "./AuthShell";
import { AuthInput, FormNote, SubmitButton } from "./AuthField";

// Step 2 of a password reset: the emailed code and a new password; back to log in on success.

const ResetPasswordForm = () => {
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState(null);
  const navigate = useNavigate();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ defaultValues: { otp: "", password: "" } });

  const onSubmit = async ({ otp, password }) => {
    setLoading(true);
    setError(null);
    try {
      await axios.post(`${API_BASE_URL}/auth/password/reset`, { otp, password });
      setSuccess(true);
      setTimeout(() => navigate("/signin"), 3000);
    } catch (err) {
      setError(err.response?.data?.message || "Invalid code, or something went wrong.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell>
      {success ? (
        <div className="text-center">
          <CheckCircledIcon className="mx-auto mb-4 h-12 w-12 text-[#20b26c]" />
          <h1 className="text-[24px] font-semibold">Password reset</h1>
          <p className="mt-2 text-[14px] text-[#71757a]">Taking you back to log in…</p>
        </div>
      ) : (
        <>
          <h1 className="text-[24px] font-semibold">Set a new password</h1>
          <p className="mt-2 mb-8 text-[14px] text-[#71757a]">Enter the code from your email and choose a new password.</p>
          <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
            <AuthInput
              label="Verification code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="6-digit code"
              error={errors.otp?.message}
              {...register("otp", { required: "Enter the code from your email" })}
            />
            <AuthInput
              label="New password"
              type="password"
              autoComplete="new-password"
              placeholder="New password"
              error={errors.password?.message}
              {...register("password", { required: "Choose a new password" })}
            />
            <FormNote error>{error}</FormNote>
            <SubmitButton loading={loading}>Reset password</SubmitButton>
            <button type="button" onClick={() => navigate("/signin")} className="text-[13px] text-[#dc2626] hover:underline">
              Back to log in
            </button>
          </form>
        </>
      )}
    </AuthShell>
  );
};

export default ResetPasswordForm;

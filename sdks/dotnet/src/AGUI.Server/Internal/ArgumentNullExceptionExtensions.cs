#if NETSTANDARD2_0 || NET472
using System.Runtime.CompilerServices;

namespace AGUI.Server;

internal static class ArgumentNullExceptionExtensions
{
    extension(ArgumentNullException)
    {
        public static void ThrowIfNull(
            object? argument,
            [CallerArgumentExpression(nameof(argument))] string? paramName = null) =>
            ArgumentNullThrowHelper.ThrowIfNull(argument, paramName);
    }
}
#endif

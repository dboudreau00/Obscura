using System.Security.Cryptography;

namespace Obscura.Core;

/// <summary>
/// The ciphertext of a file, produced as it is read, so that memory does not grow with the file.
///
/// The size goes into the authenticated header, which comes first, so it has to be known up front. A source
/// that turns out shorter or longer than announced fails the read instead of producing a file whose header
/// is wrong.
///
/// The end of the stream is reported only after two checks: the source has no more bytes, and the vault is
/// still unlocked. A backend reads to the end before it makes the object visible, which is what turns those
/// checks into "nothing was stored" (spec section 2).
/// </summary>
internal sealed class EncryptingStream : Stream
{
    private readonly Stream _source;
    private readonly ObscuraCrypto.MasterKey _key;
    private readonly ObscuraCrypto.ContentHeader _header;
    private readonly AesGcm _gcm;
    private readonly byte[] _plain;
    private readonly byte[] _ready;
    private int _at;
    private int _available;
    private int _next;
    private bool _ended;

    public EncryptingStream(Stream source, long length, ObscuraCrypto.MasterKey key, string vaultId, int chunkSize)
    {
        var (bytes, header) = ObscuraCrypto.BuildHeader(key.EncKey, vaultId, length, chunkSize);
        _source = source;
        _key = key;
        _header = header;
        _gcm = new AesGcm(header.FileKey, ObscuraCrypto.GcmTagLength);
        _plain = new byte[(int)Math.Min(chunkSize, length)];
        _ready = new byte[Math.Max(ObscuraCrypto.HeaderLength, _plain.Length + ObscuraCrypto.GcmTagLength)];
        bytes.CopyTo(_ready, 0);
        _available = bytes.Length;
    }

    public override int Read(Span<byte> buffer)
    {
        if (buffer.Length == 0) return 0;
        if (_at == _available && !Advance()) return 0;
        var take = Math.Min(buffer.Length, _available - _at);
        _ready.AsSpan(_at, take).CopyTo(buffer);
        _at += take;
        return take;
    }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

    private bool Advance()
    {
        if (_next < _header.ChunkCount)
        {
            var plaintext = _plain.AsSpan(0, ObscuraCrypto.ChunkLength(_header, _next));
            if (_source.ReadAtLeast(plaintext, plaintext.Length, throwOnEndOfStream: false) < plaintext.Length)
            {
                throw new SourceChangedException();
            }
            _available = plaintext.Length + ObscuraCrypto.GcmTagLength;
            ObscuraCrypto.SealChunk(_gcm, _header, _next, plaintext, _ready.AsSpan(0, _available));
            _at = 0;
            _next++;
            return true;
        }

        if (!_ended)
        {
            if (_source.ReadByte() >= 0) throw new SourceChangedException();
            _key.AssertLive();
            _ended = true;
        }
        return false;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _gcm.Dispose();
            CryptographicOperations.ZeroMemory(_plain);
        }
        base.Dispose(disposing);
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

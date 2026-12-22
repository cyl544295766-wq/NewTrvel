package com.travelos.auth;

import com.travelos.common.ApiException;
import com.travelos.common.JwtUtil;
import com.travelos.entity.User;
import com.travelos.service.UserService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseCookie;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Date;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

@Service
public class AuthService {

  private static final long SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60L;
  private static final Pattern USERNAME_PATTERN = Pattern.compile("^[A-Za-z0-9_]{3,20}$");
  /** 登录失败统一文案：不存在 / 口令错误 / 已注销 / 已禁用 返回完全一致的 400（防账号枚举） */
  static final String LOGIN_FAILED_MESSAGE = "用户名或密码错误";
  /**
   * 用户不存在时用于「等时比较」的占位哈希：让不存在账号的登录也执行一次 BCrypt，
   * 避免用响应耗时差异区分账号是否存在（防枚举补充手段，该哈希不可能比对成功）。
   */
  private static final String NONEXISTENT_ACCOUNT_HASH =
      new BCryptPasswordEncoder().encode("travel-os-nonexistent-account-placeholder");

  private final UserService userService;
  private final com.travelos.service.AuditService auditService;
  private final com.travelos.service.FileStorageService fileStorageService;
  private final com.travelos.service.NotificationStreamService streamService;
  private final AuthRateLimiter rateLimiter;
  private final BCryptPasswordEncoder passwordEncoder = new BCryptPasswordEncoder();
  private final String jwtSecret;
  private final String cookieName;
  private final boolean secureCookie;

  public AuthService(UserService userService,
      com.travelos.service.AuditService auditService,
      com.travelos.service.FileStorageService fileStorageService,
      com.travelos.service.NotificationStreamService streamService,
      AuthRateLimiter rateLimiter,
      @Value("${jwt.secret}") String jwtSecret,
      @Value("${auth.cookie-name:access_token}") String cookieName,
      @Value("${auth.secure-cookie:false}") boolean secureCookie) {
    this.userService = userService;
    this.auditService = auditService;
    this.fileStorageService = fileStorageService;
    this.streamService = streamService;
    this.rateLimiter = rateLimiter;
    this.jwtSecret = jwtSecret;
    this.cookieName = cookieName;
    this.secureCookie = secureCookie;
  }

  /** 注册：校验用户名/密码规则与唯一性，BCrypt 存储密码，注册即自动登录。 */
  @Transactional
  public Map<String, Object> register(String username, String password) {
    String normalized = username == null ? "" : username.trim();
    if (!USERNAME_PATTERN.matcher(normalized).matches()) {
      throw ApiException.badRequest("用户名须为 3-20 位字母、数字或下划线");
    }
    if (!isPasswordValid(password)) {
      throw ApiException.badRequest("密码至少 8 位，且须同时包含字母和数字");
    }
    String lower = normalized.toLowerCase(java.util.Locale.ROOT);
    Long exists = userService.countByUsernameIgnoreCase(lower);
    if (exists != null && exists > 0) {
      throw new ApiException(409, "该用户名已被注册");
    }

    User user = new User();
    user.setUsername(normalized);
    user.setDisplayName(normalized);
    user.setPasswordHash(passwordEncoder.encode(password));
    user.setStatus("active");
    user.setRole("user");
    userService.createUser(user);

    String token = JwtUtil.sign(jwtSecret, Map.of("sub", user.getId(), "username", user.getUsername()),
        SEVEN_DAYS_SECONDS);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("user", userService.toPublicUser(user));
    body.put("token", token);
    return body;
  }

  public boolean isPasswordValid(String password) {
    if (password == null || password.length() < 8) {
      return false;
    }
    return password.chars().anyMatch(Character::isLetter)
        && password.chars().anyMatch(Character::isDigit);
  }

  /**
   * 登录（带来源 IP 的限流上下文）：
   * <ul>
   *   <li>先<b>原子预占</b>额度（三维度检查 + 计数一次完成，见
   *       {@link AuthRateLimiter#beginLoginAttempt}）——并发下进入用户查询/BCrypt 的
   *       请求不会超过阈值，其余直接 429；</li>
   *   <li>「用户不存在 / 口令错误 / 已注销 / 已禁用」返回<b>完全一致</b>的 400 与文案，
   *       消除账号枚举差异；不存在账号也执行一次 BCrypt 比对，压缩耗时侧信道；</li>
   *   <li>认证失败：预占即失败计数（不回退）；成功：只撤销自己的预占并清除该
   *       (账号, IP) 的计数；<b>意外异常</b>回退预占，避免系统性错误吃掉用户额度。</li>
   * </ul>
   */
  public Map<String, Object> login(String username, String password, String clientIp) {
    AuthRateLimiter.LoginPermit permit = rateLimiter.beginLoginAttempt(clientIp, username);
    try {
      String candidate = password == null ? "" : password;
      User user = userService.findByUsername(username);
      String storedHash = user != null && user.getPasswordHash() != null
          ? user.getPasswordHash() : NONEXISTENT_ACCOUNT_HASH;
      boolean passwordMatches = passwordEncoder.matches(candidate, storedHash);
      boolean active = user != null && "active".equals(user.getStatus());
      if (!active || !passwordMatches) {
        throw ApiException.badRequest(LOGIN_FAILED_MESSAGE); // 计数保留（失败计入）
      }
      userService.updateLastLoginAt(user.getId());
      String token = JwtUtil.sign(jwtSecret,
          Map.of("sub", user.getId(), "username", user.getUsername()), SEVEN_DAYS_SECONDS);
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("user", userService.toPublicUser(user));
      body.put("token", token);
      rateLimiter.completeLoginSuccess(permit); // 结算放在最后：之后不再有可失败步骤
      return body;
    } catch (ApiException ex) {
      throw ex; // 统一 400（认证失败）：预占保留即失败计数；429 不会在本 try 内产生
    } catch (RuntimeException ex) {
      rateLimiter.abandonLoginAttempt(permit); // 意外异常回退，不留下错误计数
      throw ex;
    }
  }

  /** 注销：需密码确认；软删除（status=deleted + deleted_at），Cookie 由 Controller 清除。 */
  @Transactional
  public void deactivate(UserContext currentUser, String password) {
    User user = userService.findById(currentUser.id());
    if (user == null) {
      throw ApiException.unauthorized("Unauthorized");
    }
    if (!passwordEncoder.matches(password == null ? "" : password, user.getPasswordHash())) {
      throw ApiException.badRequest("密码错误，无法注销");
    }
    user.setStatus("deleted");
    user.setDeletedAt(new Date());
    user.setTokenValidAfter(new Date()); // P2-1：作废全部存量令牌（防复活的边界场景）
    userService.updateUser(user);
    // 会话撤销同步：主动结束该用户既有通知 SSE（多标签页连接全部关闭并清理注册表）
    streamService.closeAll(user.getId());
    auditService.record(user.getId(), null, "account_deactivated", "user", user.getId(),
        Map.of("username", user.getUsername()));
  }

  /**
   * 修改密码：验证当前密码 → 校验新密码规则 → 拒绝与当前相同 → BCrypt 保存。
   * P2-1：同时把 token_valid_after 刷新为当前时间——所有早于该时刻签发的 JWT
   * （包括其他设备与可能已泄露的令牌）立即失效，需重新登录；当前设备也会被登出。
   */
  @Transactional
  public void changePassword(UserContext currentUser, String oldPassword, String newPassword) {
    User user = userService.findById(currentUser.id());
    if (user == null) {
      throw ApiException.unauthorized("Unauthorized");
    }
    if (!passwordEncoder.matches(oldPassword == null ? "" : oldPassword, user.getPasswordHash())) {
      throw ApiException.badRequest("当前密码不正确");
    }
    if (!isPasswordValid(newPassword)) {
      throw ApiException.badRequest("新密码至少 8 位，且须同时包含字母和数字");
    }
    if (passwordEncoder.matches(newPassword, user.getPasswordHash())) {
      throw ApiException.badRequest("新密码不能与当前密码相同");
    }
    user.setPasswordHash(passwordEncoder.encode(newPassword));
    user.setTokenValidAfter(new Date());
    userService.updateUser(user);
    // 会话撤销同步：主动结束该用户既有通知 SSE（改密后旧 Cookie/Bearer 的新请求
    // 已被水位作废，这里让已建立的流也立即结束，前端失效检测随后清登录态跳登录）
    streamService.closeAll(user.getId());
    auditService.record(user.getId(), null, "password_changed", "user", user.getId(),
        Map.of("username", user.getUsername()));
  }

  /**
   * 更新账户资料：显示名（1–30 字符）与头像。头像支持 data URL 上传（落盘转受管地址）
   * 或已是受管地址；传空字符串清空头像，传 null 的字段保持不变。
   * 更换/清空头像时清理旧的受管文件。
   */
  @Transactional
  public Map<String, Object> updateProfile(UserContext currentUser, String displayName, String avatarUrl) {
    User user = userService.findById(currentUser.id());
    if (user == null) {
      throw ApiException.unauthorized("Unauthorized");
    }
    if (!"active".equals(user.getStatus())) {
      throw ApiException.forbidden("账户不可用");
    }
    if (displayName != null) {
      String name = displayName.trim();
      if (name.isEmpty() || name.length() > 30) {
        throw ApiException.badRequest("显示名需为 1–30 个字符");
      }
      user.setDisplayName(name);
    }
    if (avatarUrl != null) {
      String old = user.getAvatarUrl();
      String value = avatarUrl.trim();
      if (value.isEmpty()) {
        user.setAvatarUrl(null);
      } else if (fileStorageService.isDataUrl(value)) {
        user.setAvatarUrl(fileStorageService.storeDataUrl(value, user.getId()));
      } else if (fileStorageService.isManagedFileUrl(value) && value.equals(old)) {
        // 只允许保留当前头像地址：禁止借用他人 /files/** 文件做头像（写路径加固）
        user.setAvatarUrl(value);
      } else {
        throw ApiException.badRequest("头像仅支持上传图片（data URL）或保持当前头像地址");
      }
      if (old != null && !old.equals(user.getAvatarUrl())) {
        fileStorageService.deleteIfManaged(old);
      }
    }
    userService.updateUser(user);
    auditService.record(user.getId(), null, "profile_updated", "user", user.getId(),
        Map.of("displayName", String.valueOf(user.getDisplayName())));
    return Map.of("user", userService.toPublicUser(user));
  }

  public Map<String, Object> getMe(UserContext currentUser) {
    User user = userService.findById(currentUser.id());
    if (user == null) {
      throw ApiException.unauthorized("Unauthorized");
    }
    if (!"active".equals(user.getStatus())) {
      throw ApiException.forbidden("账户不可用");
    }
    return Map.of("user", userService.toPublicUser(user));
  }

  public void logout(javax.servlet.http.HttpServletRequest request) {
    String token = AuthInterceptor.readToken(request, cookieName);
    if (token == null) return;
    Map<String, Object> claims = JwtUtil.verify(jwtSecret, token);
    if (claims != null && claims.get("exp") instanceof Number expiry) {
      userService.revokeToken(token, expiry.longValue());
    }
  }

  public ResponseCookie buildAuthCookie(String token) {
    return ResponseCookie.from(cookieName, token)
        .httpOnly(true)
        .sameSite("Lax")
        .secure(secureCookie)
        .maxAge(SEVEN_DAYS_SECONDS)
        .path("/")
        .build();
  }

  public ResponseCookie buildClearCookie() {
    return ResponseCookie.from(cookieName, "")
        .httpOnly(true)
        .sameSite("Lax")
        .secure(secureCookie)
        .maxAge(0)
        .path("/")
        .build();
  }
}

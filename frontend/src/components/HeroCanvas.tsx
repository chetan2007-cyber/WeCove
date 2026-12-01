import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';

export const HeroCanvas: React.FC = () => {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const currentMount = mountRef.current;
    if (!currentMount) return;

    // Check for reduced motion
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Scene, Camera, Renderer
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(
      45,
      currentMount.clientWidth / currentMount.clientHeight,
      0.1,
      1000
    );
    camera.position.z = 18;

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(currentMount.clientWidth, currentMount.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    currentMount.appendChild(renderer.domElement);

    // Group for geometric construct
    const group = new THREE.Group();
    scene.add(group);

    // 1. Subtle architectural isometric wireframe grid
    const gridGeometry = new THREE.PlaneGeometry(30, 30, 24, 24);
    const gridMaterial = new THREE.MeshBasicMaterial({
      color: 0xd1cfcc,
      wireframe: true,
      transparent: true,
      opacity: 0.35,
    });
    const gridMesh = new THREE.Mesh(gridGeometry, gridMaterial);
    gridMesh.rotation.x = -Math.PI / 2.5;
    gridMesh.position.y = -4;
    group.add(gridMesh);

    // 2. Sophisticated intersecting icosahedron wireframe (representing product structural precision)
    const icoGeometry = new THREE.IcosahedronGeometry(5, 1);
    const icoWireframe = new THREE.WireframeGeometry(icoGeometry);
    const lineMaterial = new THREE.LineBasicMaterial({
      color: 0x6f4e37,
      transparent: true,
      opacity: 0.5,
    });
    const icosahedronLines = new THREE.LineSegments(icoWireframe, lineMaterial);
    icosahedronLines.position.set(4, 1, -2);
    group.add(icosahedronLines);

    // 3. Inner accent structure in Pale Lavender
    const innerGeometry = new THREE.OctahedronGeometry(2.5, 0);
    const innerWireframe = new THREE.WireframeGeometry(innerGeometry);
    const innerMaterial = new THREE.LineBasicMaterial({
      color: 0xe6e0f0,
      transparent: true,
      opacity: 0.65,
    });
    const innerLines = new THREE.LineSegments(innerWireframe, innerMaterial);
    innerLines.position.set(4, 1, -2);
    group.add(innerLines);

    // Mouse movement interaction (bounded parallax tilt, never accumulates into velocity)
    let mouseX = 0;
    let mouseY = 0;
    let targetX = 0;
    let targetY = 0;
    let baseRotationY = 0;

    const handleMouseMove = (event: MouseEvent) => {
      const windowHalfX = Math.max(window.innerWidth / 2, 1);
      const windowHalfY = Math.max(window.innerHeight / 2, 1);
      const normX = Math.max(-1, Math.min(1, (event.clientX - windowHalfX) / windowHalfX));
      const normY = Math.max(-1, Math.min(1, (event.clientY - windowHalfY) / windowHalfY));
      mouseX = normX * 0.25;
      mouseY = normY * 0.25;
    };

    window.addEventListener('mousemove', handleMouseMove, { passive: true });

    // Handle Resize
    const handleResize = () => {
      if (!currentMount) return;
      const width = currentMount.clientWidth;
      const height = Math.max(currentMount.clientHeight, 1);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height);
    };

    window.addEventListener('resize', handleResize);

    // Animation Loop (delta-time normalized so 60Hz/120Hz/144Hz spin at the same calm speed)
    let animationFrameId: number;
    let lastTime = performance.now();

    const animate = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      if (!prefersReducedMotion) {
        const smoothFactor = 1 - Math.exp(-3.5 * dt);
        targetX += (mouseX - targetX) * smoothFactor;
        targetY += (mouseY - targetY) * smoothFactor;

        baseRotationY += 0.09 * dt;
        group.rotation.x = targetY * 0.8;
        group.rotation.y = baseRotationY + targetX * 0.8;

        icosahedronLines.rotation.x += 0.06 * dt;
        icosahedronLines.rotation.y += 0.09 * dt;
        innerLines.rotation.x -= 0.12 * dt;
        innerLines.rotation.y -= 0.12 * dt;
      }

      renderer.render(scene, camera);
      animationFrameId = requestAnimationFrame(animate);
    };

    animationFrameId = requestAnimationFrame(animate);

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('resize', handleResize);
      cancelAnimationFrame(animationFrameId);
      if (currentMount && renderer.domElement) {
        currentMount.removeChild(renderer.domElement);
      }
      gridGeometry.dispose();
      gridMaterial.dispose();
      icoGeometry.dispose();
      icoWireframe.dispose();
      lineMaterial.dispose();
      innerGeometry.dispose();
      innerWireframe.dispose();
      innerMaterial.dispose();
      renderer.dispose();
    };
  }, []);

  return (
    <div
      ref={mountRef}
      className="absolute inset-0 pointer-events-none opacity-60 z-0 overflow-hidden"
      aria-hidden="true"
    />
  );
};
